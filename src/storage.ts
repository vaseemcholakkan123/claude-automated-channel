// Filesystem storage: atomic writes, simple lock files, job records, usage ledger.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { channelData, jobDir, jobsDir, dataRoot } from './config.ts';
import type { Ctx } from './context.ts';
import type { FormatId, Idea, Job, JobStatus } from './types.ts';

// ---------------------------------------------------------------- atomic IO

export function writeFileAtomic(file: string, data: string | Buffer, mode?: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, data, mode !== undefined ? { mode } : undefined);
  fs.renameSync(tmp, file);
}
export function writeJson(file: string, obj: unknown, mode?: number): void {
  writeFileAtomic(file, JSON.stringify(obj, null, 2) + '\n', mode);
}
export function readJson<T>(file: string, fallback?: T): T {
  if (!fs.existsSync(file)) {
    if (fallback !== undefined) return fallback;
    throw new Error(`missing file: ${file}`);
  }
  return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
}
export function exists(file: string): boolean { return fs.existsSync(file) && fs.statSync(file).size > 0; }

// ---------------------------------------------------------------- locks

export class LockedError extends Error {}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

/**
 * Exclusive lock file (O_EXCL). A lock is stale when its process is gone or it is
 * older than maxAgeMs; stale locks are taken over. Returns a release function.
 */
export function acquireLock(file: string, maxAgeMs = 6 * 3600_000): () => void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const mine = JSON.stringify({ pid: process.pid, at: new Date().toISOString() });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(file, 'wx');
      fs.writeSync(fd, mine);
      fs.closeSync(fd);
      return () => { try { if (fs.readFileSync(file, 'utf8') === mine) fs.unlinkSync(file); } catch { /* already gone */ } };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      let info: { pid?: number; at?: string } = {};
      try { info = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* unreadable = stale */ }
      const age = info.at ? Date.now() - Date.parse(info.at) : Infinity;
      const stale = !info.pid || !pidAlive(info.pid) || age > maxAgeMs;
      if (!stale) throw new LockedError(`locked by pid ${info.pid} since ${info.at} (${file})`);
      fs.rmSync(file, { force: true });
    }
  }
  throw new LockedError(`could not acquire ${file}`);
}

export async function withLock<T>(file: string, fn: () => Promise<T>, maxAgeMs?: number): Promise<T> {
  const release = acquireLock(file, maxAgeMs);
  try { return await fn(); } finally { release(); }
}

// ---------------------------------------------------------------- jobs

export function slugify(s: string): string {
  return s.toLowerCase().normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/[\s_]+/g, '-').replace(/-+/g, '-').slice(0, 40).replace(/-$/, '') || 'video';
}

export function localDate(d: Date, tz: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

export function jobFile(channelId: string, jobId: string): string { return path.join(jobDir(channelId, jobId), 'job.json'); }

export function createJob(ctx: Ctx, p: { channelId: string; timezone: string; format: FormatId; topic: string; idea?: Idea; strategyVersion: number }): Job {
  const date = localDate(ctx.now(), p.timezone);
  let id = `${date}-${slugify(p.topic)}`;
  for (let n = 2; fs.existsSync(jobDir(p.channelId, id)); n++) id = `${date}-${slugify(p.topic)}-${n}`;
  const at = ctx.now().toISOString();
  const job: Job = {
    id, channelId: p.channelId, format: p.format, topic: p.topic, idea: p.idea,
    createdAt: at, updatedAt: at, status: 'planned', completedSteps: [], artifacts: {},
    retries: {}, sessions: {}, strategyVersion: p.strategyVersion,
    experimentId: p.idea?.experimentId, mock: ctx.dryRun, mockSteps: [], approvals: {}, notes: {},
    history: [{ at, status: 'planned', note: 'created' }],
  };
  fs.mkdirSync(jobDir(p.channelId, id), { recursive: true });
  saveJob(ctx, job);
  return job;
}

export function saveJob(ctx: Ctx, job: Job): void {
  job.updatedAt = ctx.now().toISOString();
  writeJson(jobFile(job.channelId, job.id), job);
}

export function setStatus(ctx: Ctx, job: Job, status: JobStatus, note?: string): void {
  if (job.status !== status || note) job.history.push({ at: ctx.now().toISOString(), status, note });
  job.status = status;
  saveJob(ctx, job);
}

export function loadJob(channelId: string, jobId: string): Job {
  return readJson<Job>(jobFile(channelId, jobId));
}

export function listJobs(channelId: string): Job[] {
  const dir = jobsDir(channelId);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((d) => fs.existsSync(path.join(dir, d, 'job.json')))
    .map((d) => readJson<Job>(path.join(dir, d, 'job.json')))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** Find a job by id across all channels (job ids are unique per channel; first match wins). */
export function findJob(jobId: string): Job {
  if (!fs.existsSync(dataRoot())) throw new Error(`job ${jobId} not found`);
  for (const ch of fs.readdirSync(dataRoot())) {
    const f = jobFile(ch, jobId);
    if (fs.existsSync(f)) return readJson<Job>(f);
  }
  throw new Error(`job ${jobId} not found (see: npm run status -- <channel>)`);
}

// ---------------------------------------------------------------- usage ledger

export interface UsageMonth {
  elevenlabsCharacters: number;
  claude: Record<string, { runs: number; reportedCostUsd: number }>;
}

function usageFile(d: Date): string { return path.join(dataRoot(), '_usage', `${d.toISOString().slice(0, 7)}.json`); }

export function readUsage(d: Date): UsageMonth {
  return readJson<UsageMonth>(usageFile(d), { elevenlabsCharacters: 0, claude: {} });
}
export function addUsage(d: Date, f: (u: UsageMonth) => void): void {
  const u = readUsage(d);
  f(u);
  writeJson(usageFile(d), u);
}

export function appendLog(channelId: string, line: string, d = new Date()): void {
  const file = path.join(channelData(channelId), 'logs', `${d.toISOString().slice(0, 10)}.log`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${d.toISOString()} ${line}\n`);
}
