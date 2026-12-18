// Self-improvement: validate Claude's strategy proposals, auto-apply only well-supported
// minor findings (when enabled), queue everything else for the owner, keep dated history.
import fs from 'node:fs';
import path from 'node:path';
import { channelData, channelDir } from './config.ts';
import type { Ctx } from './context.ts';
import { readJson, writeFileAtomic, writeJson } from './storage.ts';
import type { ChannelConfig } from './types.ts';

export const MAJOR_CATEGORIES = ['niche', 'voice', 'brand', 'frequency', 'format', 'audience'] as const;
export const ALLOWED_TARGET = 'learned-strategy.md';
export const MIN_SAMPLE = 3;

export interface StrategyChange {
  id: string;
  type: 'minor' | 'major';
  category: string;
  target: string;
  text: string;
  evidence: string;
  sampleSize: number;
  confidence?: 'weak' | 'moderate' | 'strong';
}
export interface Experiment { id: string; hypothesis: string; variable: string; control: string; variant: string; successMetric: string; minVideos: number; status?: 'active' | 'completed' | 'abandoned' }
export interface Proposal { date: string; basedOn?: string; changes: StrategyChange[]; experiments?: Experiment[] }

export interface ValidatedChange extends StrategyChange { decision: 'auto-apply' | 'needs-approval' | 'rejected'; reason: string }

export function learnedFile(channelId: string): string { return path.join(channelDir(channelId), 'learned-strategy.md'); }

export function readStrategyVersion(channelId: string): number {
  const f = learnedFile(channelId);
  if (!fs.existsSync(f)) return 1;
  const m = fs.readFileSync(f, 'utf8').match(/<!--\s*strategy-version:\s*(\d+)\s*-->/);
  return m ? Number(m[1]) : 1;
}

export function validateProposal(p: Proposal, ch: ChannelConfig): { changes: ValidatedChange[]; errors: string[] } {
  const errors: string[] = [];
  if (!p || !Array.isArray(p.changes)) return { changes: [], errors: ['proposal must have a "changes" array'] };
  const ids = new Set<string>();
  const changes = p.changes.map((c, i): ValidatedChange => {
    const base = { ...c, sampleSize: Number(c.sampleSize) || 0 };
    const reject = (reason: string): ValidatedChange => ({ ...base, decision: 'rejected', reason });
    if (!c.id || ids.has(c.id)) return reject(`changes[${i}]: missing or duplicate id`);
    ids.add(c.id);
    if (c.target !== ALLOWED_TARGET) return reject(`only ${ALLOWED_TARGET} can be changed automatically; "${c.target}" is owner-controlled`);
    if (typeof c.text !== 'string' || !c.text.trim() || c.text.length > 800) return reject('text must be 1-800 characters');
    if (/^#|\n#/.test(c.text)) return reject('text must not contain markdown headings');
    if (typeof c.evidence !== 'string' || !c.evidence.trim()) return reject('evidence is required');
    const major = c.type === 'major' || (MAJOR_CATEGORIES as readonly string[]).includes(c.category);
    if (major) return { ...base, type: 'major', decision: 'needs-approval', reason: 'major decision (niche, voice, brand, format, audience or frequency) needs the owner' };
    if (base.sampleSize < MIN_SAMPLE || c.confidence === 'weak') return { ...base, confidence: 'weak', decision: 'needs-approval', reason: `weak evidence (n=${base.sampleSize}, need >= ${MIN_SAMPLE}); not auto-applied` };
    if (!ch.learning.autoApplyMinorChanges) return { ...base, decision: 'needs-approval', reason: 'learning.autoApplyMinorChanges is off' };
    return { ...base, decision: 'auto-apply', reason: 'minor, supported by evidence' };
  });
  return { changes, errors };
}

function pendingFile(channelId: string): string { return path.join(channelData(channelId), 'experiments', 'pending-approvals.json'); }

/** Apply validated changes: append to learned-strategy.md (with history snapshot) or queue for approval. */
export function applyProposal(ctx: Ctx, ch: ChannelConfig, p: Proposal): { applied: ValidatedChange[]; pending: ValidatedChange[]; rejected: ValidatedChange[] } {
  const { changes } = validateProposal(p, ch);
  const applied = changes.filter((c) => c.decision === 'auto-apply');
  const pending = changes.filter((c) => c.decision === 'needs-approval');
  const rejected = changes.filter((c) => c.decision === 'rejected');
  if (applied.length) appendFindings(ctx, ch.id, applied, 'auto-applied');
  if (pending.length) {
    const q = readJson<ValidatedChange[]>(pendingFile(ch.id), []);
    for (const c of pending) if (!q.some((x) => x.id === c.id)) q.push(c);
    writeJson(pendingFile(ch.id), q);
  }
  for (const e of p.experiments ?? []) {
    if (!e.id || !e.hypothesis) continue;
    const f = path.join(channelData(ch.id), 'experiments', `${e.id.replace(/[^\w-]/g, '_')}.json`);
    if (!fs.existsSync(f)) writeJson(f, { ...e, status: e.status ?? 'active', createdAt: ctx.now().toISOString() });
  }
  logHistory(ctx, ch.id, { date: p.date, applied: applied.map((c) => c.id), pending: pending.map((c) => c.id), rejected: rejected.map((c) => ({ id: c.id, reason: c.reason })) });
  return { applied, pending, rejected };
}

export function approvePending(ctx: Ctx, ch: ChannelConfig, changeId: string): ValidatedChange {
  const q = readJson<ValidatedChange[]>(pendingFile(ch.id), []);
  const c = q.find((x) => x.id === changeId);
  if (!c) throw new Error(`no pending strategy change "${changeId}" for ${ch.id} (see data/${ch.id}/experiments/pending-approvals.json)`);
  appendFindings(ctx, ch.id, [c], c.type === 'major' ? 'approved by owner (major: also update brand.md / content-strategy.md / channel.json yourself if needed)' : 'approved by owner');
  writeJson(pendingFile(ch.id), q.filter((x) => x.id !== changeId));
  logHistory(ctx, ch.id, { date: ctx.now().toISOString().slice(0, 10), approved: [changeId] });
  return c;
}

function appendFindings(ctx: Ctx, channelId: string, changes: StrategyChange[], how: string): void {
  const f = learnedFile(channelId);
  const before = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '# Learned strategy\n\n<!-- strategy-version: 1 -->\n';
  const v = readStrategyVersion(channelId);
  const hist = path.join(channelData(channelId), 'strategy-history', `${ctx.now().toISOString().slice(0, 10)}-v${v}.md`);
  if (!fs.existsSync(hist)) writeFileAtomic(hist, before);
  const date = ctx.now().toISOString().slice(0, 10);
  const block = changes.map((c) => `- (${date}, v${v + 1}, ${how}, ${c.category}, n=${c.sampleSize}${c.confidence ? `, ${c.confidence}` : ''}) ${c.text.trim()}\n  - Evidence: ${c.evidence.trim()}`).join('\n');
  let next = /<!--\s*strategy-version:\s*\d+\s*-->/.test(before)
    ? before.replace(/<!--\s*strategy-version:\s*\d+\s*-->/, `<!-- strategy-version: ${v + 1} -->`)
    : before.replace(/^(# .*\n)/, `$1\n<!-- strategy-version: ${v + 1} -->\n`);
  if (!/^## Findings/m.test(next)) next = next.trimEnd() + '\n\n## Findings\n';
  next = next.trimEnd() + '\n' + block + '\n';
  writeFileAtomic(f, next);
}

function logHistory(ctx: Ctx, channelId: string, entry: Record<string, unknown>): void {
  const f = path.join(channelData(channelId), 'strategy-history', 'changes.jsonl');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.appendFileSync(f, JSON.stringify({ at: ctx.now().toISOString(), ...entry }) + '\n');
}
