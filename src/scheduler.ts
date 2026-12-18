// `npm run tick`: the only scheduler entry point (call it from cron/launchd every ~15 min).
// Order per channel: publishing (fast, time-sensitive) -> analytics/improvement -> new
// development jobs -> advance active jobs. Every slot is recorded in a ledger so it never
// runs twice; slots that were missed are recorded as missed and never run late.
import path from 'node:path';
import { channelData, dataRoot, listChannels, loadChannel, loadFactory } from './config.ts';
import type { Ctx } from './context.ts';
import { advance, type Env } from './pipeline.ts';
import { activeJobs, analyzeChannel, improveStrategy, newJob } from './ops.ts';
import { acquireLock, appendLog, listJobs, localDate, readJson, writeJson } from './storage.ts';
import { slotsBetween } from './time.ts';
import { FORMATS, type ChannelConfig, type FactoryConfig, type Job, type PublishMode } from './types.ts';
import { publishJob } from './youtube.ts';

export interface LedgerEntry { status: 'done' | 'missed' | 'skipped' | 'failed' | 'dry-run'; at: string; jobIds?: string[]; note?: string; attempts?: number }
export interface Ledger { since: string; slots: Record<string, LedgerEntry> }

export function ledgerFile(channelId: string, dryRun: boolean): string {
  return path.join(channelData(channelId), dryRun ? 'schedule-ledger.dry-run.json' : 'schedule-ledger.json');
}
export function readLedger(ctx: Ctx, channelId: string): Ledger {
  return readJson<Ledger>(ledgerFile(channelId, ctx.dryRun), { since: ctx.now().toISOString(), slots: {} });
}

const H = 3600_000;

export async function tick(ctx: Ctx, opts: { channel?: string } = {}): Promise<string[]> {
  const out: string[] = [];
  const say = (m: string) => { out.push(m); ctx.log(m); };
  let release: () => void;
  try { release = acquireLock(path.join(dataRoot(), ctx.dryRun ? '.tick.dry-run.lock' : '.tick.lock'), 12 * H); } catch (e) {
    say(`tick skipped: another tick is running (${(e as Error).message})`);
    return out;
  }
  try {
    const factory = loadFactory();
    const ids = opts.channel ? [opts.channel] : listChannels();
    for (const id of ids) {
      let ch: ChannelConfig;
      try { ch = loadChannel(id, { checkSkill: true }); } catch (e) { say(`[${id}] config error, skipped: ${(e as Error).message}`); continue; }
      if (!ch.enabled) { if (opts.channel) say(`[${id}] disabled (enabled=false)`); continue; }
      const env: Env = { ctx, ch, factory };
      const ledger = readLedger(ctx, id);
      const save = () => writeJson(ledgerFile(id, ctx.dryRun), ledger);
      const log = (m: string) => { say(`[${id}] ${m}`); if (!ctx.dryRun) appendLog(id, m, ctx.now()); };
      try {
        await publishing(env, ledger, save, log);
        await analysis(env, ledger, save, log);
        await development(env, ledger, save, log);
        await progress(env, log);
      } catch (e) { log(`ERROR: ${(e as Error).message}`); }
      const waiting = listJobs(id).filter((j) => j.status.startsWith('awaiting_'));
      for (const j of waiting) log(`waiting for you: ${j.id} (${j.status}) -> npm run approve -- ${j.id} --stage ${j.status === 'awaiting_script_approval' ? 'script' : 'video'}`);
    }
  } finally { release(); }
  return out;
}

function readyJobs(channelId: string, format: string): Job[] {
  return listJobs(channelId).filter((j) => j.status === 'ready' && j.format === format && !j.mock && !j.youtube?.videoId);
}

function markOld(ledger: Ledger, slots: { key: string }[], note: string, now: Date): number {
  let n = 0;
  for (const s of slots) if (!ledger.slots[s.key]) { ledger.slots[s.key] = { status: 'missed', at: now.toISOString(), note }; n++; }
  return n;
}

async function publishing(env: Env, ledger: Ledger, save: () => void, log: (m: string) => void) {
  const { ctx, ch, factory } = env;
  const now = ctx.now();
  // Interrupted uploads first: reconcile before anything else can upload.
  for (const j of listJobs(ch.id).filter((x) => x.status === 'uploading' && !x.mock)) {
    try {
      const mode: PublishMode = j.youtube?.publishAt ? 'scheduled' : ((j.youtube?.privacyStatus as PublishMode) ?? 'private');
      log(await publishJob(ctx, ch, factory, j, { mode, at: j.youtube?.publishAt, confirmPublic: mode !== 'private' && mode !== 'unlisted' && ch.youtube.allowPublicPublishing }));
    } catch (e) { log(`upload of ${j.id} still not complete: ${(e as Error).message.split('\n')[0]}`); }
  }
  if (!ch.schedule.publishing.enabled) return;
  const mode = ch.youtube.publishingMode;
  const since = new Date(Math.max(Date.parse(ledger.since), now.getTime() - 7 * 24 * H));
  for (const f of FORMATS) {
    const spec = ch.schedule.publishing[f];
    if (!spec || !ch.formats[f].enabled) continue;
    const prefix = `publish:${f}`;
    if (mode === 'scheduled') {
      const lead = factory.scheduler.minPublishLeadMinutes * 60_000;
      const too = slotsBetween(prefix, spec.days, spec.times, ch.timezone, since, new Date(now.getTime() + lead));
      if (markOld(ledger, too, 'no ready video was uploaded before the slot (not published late)', now)) save();
      const upcoming = slotsBetween(prefix, spec.days, spec.times, ch.timezone, new Date(now.getTime() + lead + 1), new Date(now.getTime() + factory.scheduler.scheduledLookaheadHours * H));
      for (const slot of upcoming) {
        if (ledger.slots[slot.key]?.status && ledger.slots[slot.key].status !== 'failed') continue;
        const job = readyJobs(ch.id, f)[0];
        if (!job) { log(`no ready ${f} video for ${slot.key} yet (will retry until the slot)`); break; }
        await publishOne(env, job, slot.key, 'scheduled', slot.at.toISOString(), ledger, save, log);
      }
    } else {
      const grace = factory.scheduler.publishGraceMinutes * 60_000;
      const old = slotsBetween(prefix, spec.days, spec.times, ch.timezone, since, new Date(now.getTime() - grace - 1));
      if (markOld(ledger, old, 'slot passed while the scheduler was not running (not published late)', now)) save();
      for (const slot of slotsBetween(prefix, spec.days, spec.times, ch.timezone, new Date(now.getTime() - grace), now)) {
        if (ledger.slots[slot.key]?.status && ledger.slots[slot.key].status !== 'failed') continue;
        const job = readyJobs(ch.id, f)[0];
        if (!job) { ledger.slots[slot.key] = { status: 'missed', at: now.toISOString(), note: `no ready ${f} video` }; save(); log(`${slot.key}: no ready ${f} video, slot missed`); continue; }
        await publishOne(env, job, slot.key, mode, undefined, ledger, save, log);
      }
    }
  }
}

async function publishOne(env: Env, job: Job, key: string, mode: PublishMode, at: string | undefined, ledger: Ledger, save: () => void, log: (m: string) => void) {
  const { ctx, ch, factory } = env;
  const prev = ledger.slots[key];
  try {
    const msg = await publishJob(ctx, ch, factory, job, { mode, at, slotKey: key, confirmPublic: false });
    ledger.slots[key] = { status: ctx.dryRun ? 'dry-run' : 'done', at: ctx.now().toISOString(), jobIds: [job.id], note: msg };
    log(`${key}: ${msg}`);
  } catch (e) {
    const attempts = (prev?.attempts ?? 0) + 1;
    ledger.slots[key] = { status: 'failed', at: ctx.now().toISOString(), jobIds: [job.id], attempts, note: (e as Error).message.slice(0, 500) };
    log(`${key}: publish failed (attempt ${attempts}): ${(e as Error).message.split('\n').slice(0, 3).join(' | ')}`);
    if (attempts >= factory.limits.maxRetries + 1) { ledger.slots[key].status = 'missed'; log(`${key}: giving up after ${attempts} attempts (slot marked missed)`); }
  }
  save();
}

async function analysis(env: Env, ledger: Ledger, save: () => void, log: (m: string) => void) {
  const { ctx, ch, factory } = env;
  const a = ch.schedule.analysis;
  if (!a.enabled) return;
  const now = ctx.now();
  const since = new Date(Math.max(Date.parse(ledger.since), now.getTime() - 7 * 24 * H));
  const graceStart = new Date(now.getTime() - factory.scheduler.analysisGraceHours * H);
  if (markOld(ledger, slotsBetween('analysis', a.days, [a.time], ch.timezone, since, new Date(graceStart.getTime() - 1)), 'missed (not run late)', now)) save();
  for (const slot of slotsBetween('analysis', a.days, [a.time], ch.timezone, graceStart, now)) {
    if (ledger.slots[slot.key]) continue;
    try {
      const r = await analyzeChannel(env);
      log(`analytics done: ${path.basename(r.reportFile)}`);
      if (ch.learning.enabled) {
        const imp = await improveStrategy(env);
        log(`strategy: ${imp.applied.length} applied, ${imp.pending.length} awaiting your approval, ${imp.rejected.length} rejected`);
      }
      ledger.slots[slot.key] = { status: ctx.dryRun ? 'dry-run' : 'done', at: now.toISOString() };
    } catch (e) {
      ledger.slots[slot.key] = { status: 'failed', at: now.toISOString(), note: (e as Error).message.slice(0, 500) };
      log(`analytics failed: ${(e as Error).message.split('\n')[0]}`);
    }
    save();
  }
}

export function canCreate(ctx: Ctx, ch: ChannelConfig, factory: FactoryConfig, jobs: Job[]): { allowed: number; reason?: string } {
  const today = localDate(ctx.now(), ch.timezone);
  const createdToday = jobs.filter((j) => localDate(new Date(j.createdAt), ch.timezone) === today && j.mock === ctx.dryRun).length;
  const active = jobs.filter((j) => ['planned', 'researching', 'scripting', 'generating_audio', 'animating', 'rendering', 'quality_check'].includes(j.status)).length;
  const byDay = factory.limits.maxVideosPerDay - createdToday;
  const byConc = factory.limits.maxConcurrentJobs - active;
  const allowed = Math.max(0, Math.min(byDay, byConc));
  return { allowed, reason: allowed ? undefined : byDay <= 0 ? `maxVideosPerDay (${factory.limits.maxVideosPerDay}) reached` : `maxConcurrentJobs (${factory.limits.maxConcurrentJobs}) busy` };
}

async function development(env: Env, ledger: Ledger, save: () => void, log: (m: string) => void) {
  const { ctx, ch, factory } = env;
  if (!ch.schedule.development.enabled) return;
  const now = ctx.now();
  const since = new Date(Math.max(Date.parse(ledger.since), now.getTime() - 7 * 24 * H));
  const graceStart = new Date(now.getTime() - factory.scheduler.developmentGraceHours * H);
  for (const f of FORMATS) {
    const spec = ch.schedule.development[f];
    if (!spec || !ch.formats[f].enabled) continue;
    const prefix = `develop:${f}`;
    if (markOld(ledger, slotsBetween(prefix, spec.days, [spec.time], ch.timezone, since, new Date(graceStart.getTime() - 1)), 'missed (not run late)', now)) save();
    for (const slot of slotsBetween(prefix, spec.days, [spec.time], ch.timezone, graceStart, now)) {
      if (ledger.slots[slot.key]) continue;
      const { allowed, reason } = canCreate(ctx, ch, factory, listJobs(ch.id));
      const n = Math.min(spec.count, allowed);
      if (n <= 0) { ledger.slots[slot.key] = { status: 'skipped', at: now.toISOString(), note: reason }; save(); log(`${slot.key}: skipped (${reason})`); continue; }
      const created: string[] = [];
      try {
        for (let k = 0; k < n; k++) created.push((await newJob(env, { format: f })).id);
        ledger.slots[slot.key] = { status: ctx.dryRun ? 'dry-run' : 'done', at: now.toISOString(), jobIds: created, note: n < spec.count ? `limited: ${reason ?? 'limits'}` : undefined };
        log(`${slot.key}: created ${created.join(', ')}`);
      } catch (e) {
        ledger.slots[slot.key] = { status: 'failed', at: now.toISOString(), jobIds: created, note: (e as Error).message.slice(0, 500) };
        log(`${slot.key}: could not create a job: ${(e as Error).message.split('\n')[0]}`);
      }
      save();
    }
  }
}

async function progress(env: Env, log: (m: string) => void) {
  const { ctx, factory } = env;
  const jobs = activeJobs(env.ch.id).filter((j) => j.mock === ctx.dryRun).slice(0, factory.limits.maxConcurrentJobs);
  for (const job of jobs) {
    if (job.blocked && Date.parse(job.blocked.until) > ctx.now().getTime()) { log(`${job.id}: paused until ${job.blocked.until} (${job.blocked.reason.slice(0, 80)})`); continue; }
    const r = await advance(env, job);
    log(`${job.id}: ${r} (${job.status})`);
  }
}
