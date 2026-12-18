import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { defaultChannel, loadFactory } from '../src/config.ts';
import { makeCtx } from '../src/context.ts';
import type { Job } from '../src/types.ts';
import { planPublish, resumableUpload, videoResource } from '../src/youtube.ts';
import { scriptedFetch, tempRoot } from './helpers.ts';

tempRoot();
const factory = loadFactory();
const now = new Date('2026-12-19T10:00:00Z');
const ch = defaultChannel('pub');
ch.timezone = 'Asia/Kolkata';
ch.youtube.channelId = 'UCabcdefghijklmnopqrstuv';
const job = (over: Partial<Job> = {}): Job => ({
  id: 'j', channelId: 'pub', format: 'shorts', topic: 't', createdAt: '', updatedAt: '', status: 'ready', completedSteps: [], artifacts: {}, retries: {}, sessions: {},
  strategyVersion: 1, mock: false, mockSteps: [], approvals: { script: { at: 'x' }, video: { at: 'x' } }, notes: {}, history: [], ...over,
});
const plan = (o: Parameters<typeof planPublish>[0] extends infer P ? Partial<P> : never) => planPublish({ job: job(), ch, factory, now, finalExists: true, ...o });

test('default mode is private; approvals are enforced', () => {
  assert.deepEqual(plan({}).plan, { mode: 'private', privacyStatus: 'private', publishAt: undefined });
  const r = plan({ job: job({ approvals: {} }) });
  assert.ok(r.errors.some((e) => /script approval/.test(e)) && r.errors.some((e) => /video approval/.test(e)));
});

test('public and scheduled need explicit permission', () => {
  assert.ok(plan({ mode: 'public' }).errors.some((e) => /allowPublicPublishing/.test(e)));
  assert.equal(plan({ mode: 'public', confirmPublic: true }).plan?.privacyStatus, 'public');
  assert.ok(plan({ mode: 'scheduled', at: '2026-12-20 09:00' }).errors.some((e) => /allowPublicPublishing/.test(e)));
});

test('scheduled = private + future publishAt in the channel timezone; past or too-close times are refused', () => {
  const ok = plan({ mode: 'scheduled', at: '2026-12-20 09:00', confirmPublic: true }).plan!;
  assert.deepEqual(ok, { mode: 'scheduled', privacyStatus: 'private', publishAt: '2026-12-20T03:30:00.000Z' });
  assert.ok(plan({ mode: 'scheduled', at: '2026-12-18 09:00', confirmPublic: true }).errors.some((e) => /in the past/.test(e)));
  assert.ok(plan({ mode: 'scheduled', at: '2026-12-19T10:05:00Z', confirmPublic: true }).errors.some((e) => /less than 15 min/.test(e)));
  assert.ok(plan({ mode: 'scheduled', confirmPublic: true }).errors.some((e) => /needs a publish time/.test(e)));
  assert.ok(plan({ mode: 'private', at: '2026-12-20 09:00' }).errors.some((e) => /only valid with --mode scheduled/.test(e)));
  const res = videoResource({ title: 'T', description: 'D' }, ch, ok);
  assert.equal(res.status.privacyStatus, 'private');
  assert.equal(res.status.publishAt, '2026-12-20T03:30:00.000Z');
});

test('duplicates, mock output and missing files are refused', () => {
  assert.ok(plan({ job: job({ youtube: { videoId: 'abc' } }) }).errors.some((e) => /duplicate uploads are blocked/.test(e)));
  assert.ok(plan({ job: job({ mock: true, mockSteps: ['script'] }) }).errors.some((e) => /mock output can never be uploaded/.test(e)));
  assert.ok(plan({ finalExists: false }).errors.some((e) => /final.mp4 is missing/.test(e)));
  assert.ok(plan({ job: job({ status: 'awaiting_video_approval' }) }).errors.some((e) => /only "ready"/.test(e)));
});

// ---------------- resumable upload reconciliation (mocked fetch)
const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'yf-up-')), 'v.mp4');
fs.writeFileSync(file, Buffer.alloc(1000, 7));
const resource = videoResource({ title: 'My Title', description: 'D' }, ch, { mode: 'private', privacyStatus: 'private' });

test('interrupted upload whose response was lost: probe returns the video, nothing is re-uploaded', async () => {
  const f = scriptedFetch([(u, i) => (u === 'https://up/session' && (i.headers as Record<string, string>)['content-range'] === 'bytes */1000' ? { status: 200, body: { id: 'VID1' } } : null)]);
  const v = await resumableUpload(makeCtx({ fetch: f.fn }), { token: 't', file, resource, state: { uploadUrl: 'https://up/session', uploadStartedAt: now.toISOString() }, persist: () => {} });
  assert.equal(v.id, 'VID1');
  assert.equal(f.calls.length, 1);
});

test('partial upload resumes from the next byte', async () => {
  const f = scriptedFetch([
    (u, i) => ((i.headers as Record<string, string>)['content-range'] === 'bytes */1000' ? { status: 308, headers: { range: 'bytes=0-399' } } : null),
    (u, i) => ((i.headers as Record<string, string>)['content-range'] === 'bytes 400-999/1000' ? { status: 201, body: { id: 'VID2' } } : null),
  ]);
  const v = await resumableUpload(makeCtx({ fetch: f.fn }), { token: 't', file, resource, state: { uploadUrl: 'https://up/s2', uploadStartedAt: now.toISOString() }, persist: () => {} });
  assert.equal(v.id, 'VID2');
  assert.equal((f.calls[1].init.body as Buffer).length, 600);
});

test('expired session: adopt a matching video found in the uploads playlist instead of uploading twice', async () => {
  const f = scriptedFetch([
    (u) => (u === 'https://up/old' ? { status: 404, body: 'gone' } : null),
    (u) => (u.includes('/playlistItems') ? { status: 200, body: { items: [{ snippet: { title: 'My Title', publishedAt: now.toISOString() }, contentDetails: { videoId: 'VID3' } }] } } : null),
  ]);
  const v = await resumableUpload(makeCtx({ fetch: f.fn }), { token: 't', file, resource, uploadsPlaylist: 'UU1', state: { uploadUrl: 'https://up/old', uploadStartedAt: now.toISOString() }, persist: () => {} });
  assert.equal(v.id, 'VID3');
  assert.ok(!f.calls.some((c) => c.url.includes('uploadType=resumable')), 'no new upload session');
});

test('expired session with no match: a fresh session is created and persisted before bytes are sent', async () => {
  const persisted: unknown[] = [];
  const f = scriptedFetch([
    (u) => (u === 'https://up/old2' ? { status: 410 } : null),
    (u) => (u.includes('/playlistItems') ? { status: 200, body: { items: [] } } : null),
    (u, i) => (u.includes('uploadType=resumable') && i.method === 'POST' ? { status: 200, headers: { location: 'https://up/new' } } : null),
    (u, i) => (u === 'https://up/new' && i.method === 'PUT' ? { status: 200, body: { id: 'VID4' } } : null),
  ]);
  const v = await resumableUpload(makeCtx({ fetch: f.fn }), { token: 't', file, resource, uploadsPlaylist: 'UU1', state: { uploadUrl: 'https://up/old2', uploadStartedAt: now.toISOString() }, persist: (s) => persisted.push(s) });
  assert.equal(v.id, 'VID4');
  assert.deepEqual((persisted.at(-1) as { uploadUrl: string }).uploadUrl, 'https://up/new');
});
