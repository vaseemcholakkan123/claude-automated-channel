import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { dataRoot, loadChannel, loadFactory } from '../src/config.ts';
import { canCreate, readLedger, tick } from '../src/scheduler.ts';
import { listJobs } from '../src/storage.ts';
import { addChannel, fixedNow, guardedCtx, tempRoot } from './helpers.ts';

tempRoot();
// Monday 2026-12-21 06:00 Asia/Kolkata = 00:30Z
addChannel('sched', {
  enabled: true, timezone: 'Asia/Kolkata',
  schedule: { development: { enabled: true, shorts: { days: ['mon'], time: '06:00', count: 1 } } },
});

test('a development slot runs once; repeated ticks do not duplicate it', async () => {
  const ctx = guardedCtx({ dryRun: true, now: fixedNow('2026-12-21T00:40:00Z') });
  const ledgerPath = path.join(dataRoot(), 'sched', 'schedule-ledger.dry-run.json');
  // ledger "since" before the slot so it counts as due, not missed
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  fs.writeFileSync(ledgerPath, JSON.stringify({ since: '2026-12-20T00:00:00Z', slots: {} }));
  await tick(ctx, { channel: 'sched' });
  await tick(ctx, { channel: 'sched' });
  await tick(guardedCtx({ dryRun: true, now: fixedNow('2026-12-21T03:00:00Z') }), { channel: 'sched' });
  const jobs = listJobs('sched');
  assert.equal(jobs.length, 1, 'exactly one job for the slot');
  assert.equal(jobs[0].status, 'awaiting_script_approval', 'stops at the approval gate');
  assert.equal(readLedger(ctx, 'sched').slots['develop:shorts:2026-12-21T06:00'].status, 'dry-run');
});

test('missed slots are recorded and never run late', async () => {
  const ctx = guardedCtx({ dryRun: true, now: fixedNow('2026-12-28T12:00:00Z') }); // next Monday, 11.5 h after the slot (grace 6 h)
  await tick(ctx, { channel: 'sched' });
  assert.equal(listJobs('sched').length, 1, 'no job created for the missed slot');
  assert.equal(readLedger(ctx, 'sched').slots['develop:shorts:2026-12-28T06:00'].status, 'missed');
});

test('overlapping ticks: a running tick blocks the next one', async () => {
  const lock = path.join(dataRoot(), '.tick.dry-run.lock');
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
  try {
    const out = await tick(guardedCtx({ dryRun: true }), { channel: 'sched' });
    assert.match(out[0], /tick skipped: another tick is running/);
  } finally { fs.rmSync(lock); }
});

test('daily and concurrency limits', () => {
  const ch = loadChannel('sched');
  const f = loadFactory();
  const ctx = guardedCtx({ dryRun: true, now: fixedNow('2026-12-21T05:00:00Z') });
  const jobs = listJobs('sched');
  f.limits.maxVideosPerDay = 1;
  assert.deepEqual(canCreate(ctx, ch, f, jobs), { allowed: 0, reason: 'maxVideosPerDay (1) reached' });
  f.limits.maxVideosPerDay = 5;
  assert.equal(canCreate(ctx, ch, f, jobs).allowed, 1);
});
