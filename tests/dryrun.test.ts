import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { jobDir, loadChannel, loadFactory } from '../src/config.ts';
import { generateVoiceover } from '../src/elevenlabs.ts';
import { DryRunViolation, request } from '../src/net.ts';
import { analyzeChannel, createAndAdvance } from '../src/ops.ts';
import { approve, advance } from '../src/pipeline.ts';
import { readJson } from '../src/storage.ts';
import { publishJob } from '../src/youtube.ts';
import { runClaude } from '../src/claude.ts';
import { addChannel, guardedCtx, tempRoot, type Counters } from './helpers.ts';

tempRoot();
addChannel('dry', { youtube: { channelId: 'UCabcdefghijklmnopqrstuv' } });

test('the network gateway refuses every call in dry-run', async () => {
  const counters: Counters = { fetch: 0, spawn: 0 };
  const ctx = guardedCtx({ dryRun: true }, counters);
  await assert.rejects(request(ctx, 'https://api.elevenlabs.io/v1/x', {}, { label: 'x' }), DryRunViolation);
  await assert.rejects(runClaude(ctx, loadFactory(), { task: 'research', prompt: 'x', tools: [], allowedTools: [] }), DryRunViolation);
  assert.deepEqual(counters, { fetch: 0, spawn: 0 });
});

test('full dry-run production + publish + analytics: zero network calls, zero Claude processes, outputs labelled MOCK', async () => {
  const counters: Counters = { fetch: 0, spawn: 0 };
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => { counters.fetch++; throw new Error('global fetch used'); }) as typeof fetch;
  try {
    const ctx = guardedCtx({ dryRun: true }, counters);
    const env = { ctx, ch: loadChannel('dry'), factory: loadFactory() };
    const { job } = await createAndAdvance(env, { format: 'shorts', topic: 'dry run' });
    approve(ctx, job, 'script');
    await advance(env, job);
    approve(ctx, job, 'video');
    assert.equal(job.status, 'ready');
    assert.equal(job.mock, true);
    const dir = jobDir('dry', job.id);
    assert.equal(readJson<{ mock: boolean }>(path.join(dir, 'voiceover-metadata.json')).mock, true);
    assert.match(fs.readFileSync(path.join(dir, 'quality-report.md'), 'utf8'), /MOCK/);
    assert.ok(fs.statSync(path.join(dir, 'final.mp4')).size > 10_000, 'a playable local render exists');
    const msg = await publishJob(ctx, env.ch, env.factory, job, { mode: 'private' });
    assert.match(msg, /^DRY RUN \(no YouTube call\)/);
    assert.equal(job.youtube?.videoId, undefined, 'mock publish never records a video id');
    await analyzeChannel(env);
    // a paid TTS path in dry-run is mocked too
    const tts = await generateVoiceover(ctx, env.ch, env.factory, 'hello world.', dir);
    assert.equal(tts.mock, true);
    assert.deepEqual(counters, { fetch: 0, spawn: 0 });
  } finally { globalThis.fetch = realFetch; }
});
