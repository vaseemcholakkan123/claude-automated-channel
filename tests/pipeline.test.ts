import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { jobDir, loadChannel, loadFactory } from '../src/config.ts';
import { makeCtx } from '../src/context.ts';
import { advance, approve, prepareResume, revise, type Env } from '../src/pipeline.ts';
import { createJob, loadJob, saveJob } from '../src/storage.ts';
import { addChannel, fakeClaudeSpawn, guardedCtx, setFactory, tempRoot } from './helpers.ts';

tempRoot();
addChannel('ch1');
const dry = () => guardedCtx({ dryRun: true });
const envFor = (ctx = dry()): Env => ({ ctx, ch: loadChannel('ch1'), factory: loadFactory() });

test('approval gates: script gate stops the pipeline; wrong stage cannot be approved', async () => {
  const env = envFor();
  const job = createJob(env.ctx, { channelId: 'ch1', timezone: 'UTC', format: 'shorts', topic: 'gate test', strategyVersion: 1 });
  assert.equal(await advance(env, job), 'gate');
  assert.equal(job.status, 'awaiting_script_approval');
  assert.ok(!fs.existsSync(path.join(jobDir('ch1', job.id), 'voiceover.mp3')), 'no paid asset before script approval');
  assert.throws(() => approve(env.ctx, job, 'video'), /nothing to approve at the video stage/);
  approve(env.ctx, job, 'script');
  assert.equal(job.status, 'generating_audio');
});

test('recovery: a crash mid-animation resumes there and never regenerates the voiceover', async () => {
  const env = envFor();
  const job = createJob(env.ctx, { channelId: 'ch1', timezone: 'UTC', format: 'shorts', topic: 'crash test', strategyVersion: 1 });
  await advance(env, job);
  approve(env.ctx, job, 'script');
  assert.equal(await advance(env, job), 'gate'); // full mock pipeline -> awaiting video approval
  assert.equal(job.status, 'awaiting_video_approval');
  const dir = jobDir('ch1', job.id);
  const voiceMtime = fs.statSync(path.join(dir, 'voiceover.mp3')).mtimeMs;
  // Simulate a crash during animation: status rolled back, render gone, stale lock left by a dead process.
  const crashed = loadJob('ch1', job.id);
  crashed.status = 'animating';
  crashed.completedSteps = crashed.completedSteps.filter((s) => !['animation', 'render', 'qc'].includes(s));
  saveJob(env.ctx, crashed);
  fs.rmSync(path.join(dir, 'final.mp4'));
  fs.writeFileSync(path.join(dir, '.lock'), JSON.stringify({ pid: 999999, at: new Date().toISOString() }));
  assert.equal(await advance(env, crashed), 'gate');
  assert.equal(crashed.status, 'awaiting_video_approval');
  assert.ok(fs.existsSync(path.join(dir, 'final.mp4')));
  assert.equal(fs.statSync(path.join(dir, 'voiceover.mp3')).mtimeMs, voiceMtime, 'voiceover untouched');
  // video revision keeps the audio and re-runs animation only
  revise(env.ctx, crashed, 'video', 'make the answer bigger');
  assert.equal(crashed.status, 'animating');
  assert.ok(crashed.completedSteps.includes('audio') && !crashed.completedSteps.includes('animation'));
});

test('a live lock blocks a second runner', async () => {
  const env = envFor();
  const job = createJob(env.ctx, { channelId: 'ch1', timezone: 'UTC', format: 'shorts', topic: 'lock test', strategyVersion: 1 });
  fs.writeFileSync(path.join(jobDir('ch1', job.id), '.lock'), JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
  assert.equal(await advance(env, job), 'locked');
});

test('mock and real work never mix', async () => {
  const mockJob = createJob(dry(), { channelId: 'ch1', timezone: 'UTC', format: 'shorts', topic: 'mixing', strategyVersion: 1 });
  await assert.rejects(advance(envFor(guardedCtx()), mockJob), /created in dry-run mode/);
  const realJob = createJob(guardedCtx(), { channelId: 'ch1', timezone: 'UTC', format: 'shorts', topic: 'mixing real', strategyVersion: 1 });
  await assert.rejects(advance(envFor(dry()), realJob), /real job/);
});

test('Claude usage limit pauses the job without spending a retry; resume clears it', async () => {
  setFactory({ limits: { maxRetries: 1 } });
  const reset = Math.floor(Date.now() / 1000) + 7200;
  const ctx = makeCtx({ log: () => {}, spawn: fakeClaudeSpawn({ type: 'result', is_error: true, subtype: 'success', result: `Claude AI usage limit reached|${reset}`, session_id: 's1' }, 1) });
  const env = envFor(ctx);
  const job = createJob(ctx, { channelId: 'ch1', timezone: 'UTC', format: 'shorts', topic: 'limit test', strategyVersion: 1 });
  assert.equal(await advance(env, job), 'blocked');
  assert.equal(job.status, 'researching');
  assert.equal(job.retries.research, undefined);
  assert.equal(job.blocked?.until, new Date(reset * 1000).toISOString());
  assert.equal(await advance(env, job), 'blocked', 'still paused before the reset time');
  prepareResume(ctx, job);
  assert.equal(job.blocked, undefined);
});

test('ordinary failures retry up to maxRetries, then fail with the error recorded', async () => {
  setFactory({ limits: { maxRetries: 1 } });
  let runs = 0;
  const spawn = fakeClaudeSpawn({ type: 'result', is_error: false, result: 'I did nothing', session_id: 's2' }, 0, () => { runs++; });
  const ctx = makeCtx({ log: () => {}, spawn });
  const job = createJob(ctx, { channelId: 'ch1', timezone: 'UTC', format: 'shorts', topic: 'fail test', strategyVersion: 1 });
  assert.equal(await advance(envFor(ctx), job), 'failed');
  assert.equal(runs, 2);
  assert.equal(job.status, 'failed');
  assert.match(job.error!.message, /research.md was not written/);
  assert.equal(job.sessions.research, 's2');
});
