import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { channelData, loadChannel } from '../src/config.ts';
import { makeCtx } from '../src/context.ts';
import { applyProposal, approvePending, learnedFile, readStrategyVersion, validateProposal, type Proposal } from '../src/strategy.ts';
import { addChannel, fixedNow, tempRoot } from './helpers.ts';

tempRoot();
addChannel('learn', { learning: { enabled: true, autoApplyMinorChanges: true } });
const ctx = makeCtx({ log: () => {}, now: fixedNow('2026-12-19T12:00:00Z') });
const base = { type: 'minor' as const, category: 'hook', target: 'learned-strategy.md', text: 'Open arithmetic tricks with the result first.', evidence: 'AVP +8 pts across 4 videos at day 3', sampleSize: 4, confidence: 'moderate' as const };

test('validation: brand files are protected, major/weak changes need the owner', () => {
  const ch = loadChannel('learn');
  const { changes } = validateProposal({ date: 'd', changes: [
    { ...base, id: 'ok' },
    { ...base, id: 'brand', target: 'brand.md' },
    { ...base, id: 'strat', target: 'content-strategy.md' },
    { ...base, id: 'niche', category: 'niche' },
    { ...base, id: 'freq', type: 'major', category: 'publishing-time' },
    { ...base, id: 'weak', sampleSize: 1 },
    { ...base, id: 'head', text: '# New heading' },
    { ...base, id: 'ok' },
  ] }, ch);
  const d = Object.fromEntries(changes.map((c, i) => [`${c.id}${i}`, c.decision]));
  assert.deepEqual(d, { ok0: 'auto-apply', brand1: 'rejected', strat2: 'rejected', niche3: 'needs-approval', freq4: 'needs-approval', weak5: 'needs-approval', head6: 'rejected', ok7: 'rejected' });
  ch.learning.autoApplyMinorChanges = false;
  assert.equal(validateProposal({ date: 'd', changes: [{ ...base, id: 'x' }] }, ch).changes[0].decision, 'needs-approval');
});

test('apply: appends dated evidence, bumps the version, snapshots history, queues the rest', () => {
  const ch = loadChannel('learn');
  const brandBefore = fs.readFileSync(path.join(path.dirname(learnedFile('learn')), 'brand.md'), 'utf8');
  const p: Proposal = { date: '2026-12-19', changes: [{ ...base, id: 'c1' }, { ...base, id: 'c2', category: 'voice', text: 'Try a calmer voice.' }],
    experiments: [{ id: 'exp-1', hypothesis: 'h', variable: 'hook', control: 'q', variant: 'r', successMetric: 'avp', minVideos: 4 }] };
  const r = applyProposal(ctx, ch, p);
  assert.deepEqual([r.applied.map((c) => c.id), r.pending.map((c) => c.id)], [['c1'], ['c2']]);
  assert.equal(readStrategyVersion('learn'), 2);
  const text = fs.readFileSync(learnedFile('learn'), 'utf8');
  assert.match(text, /- \(2026-12-19, v2, auto-applied, hook, n=4, moderate\) Open arithmetic tricks/);
  assert.doesNotMatch(text, /calmer voice/);
  assert.ok(fs.existsSync(path.join(channelData('learn'), 'strategy-history', '2026-12-19-v1.md')));
  assert.ok(fs.existsSync(path.join(channelData('learn'), 'experiments', 'exp-1.json')));
  assert.equal(fs.readFileSync(path.join(path.dirname(learnedFile('learn')), 'brand.md'), 'utf8'), brandBefore, 'brand.md untouched');
  approvePending(ctx, ch, 'c2');
  assert.equal(readStrategyVersion('learn'), 3);
  assert.match(fs.readFileSync(learnedFile('learn'), 'utf8'), /approved by owner \(major/);
  assert.throws(() => approvePending(ctx, ch, 'c2'), /no pending strategy change/);
});
