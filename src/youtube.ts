// YouTube Data API: per-channel OAuth (installed-app loopback + PKCE), identity check,
// resumable uploads with reconciliation, scheduling via private + publishAt, thumbnails,
// captions and status. Only deterministic code publishes; Claude never does.
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { jobDir, secretsDir } from './config.ts';
import type { Ctx } from './context.ts';
import { HttpError, request, requestJson } from './net.ts';
import { readJson, saveJob, setStatus, writeJson } from './storage.ts';
import { parsePublishTime } from './time.ts';
import type { ChannelConfig, FactoryConfig, Job, PublishMode } from './types.ts';
import { PUBLISH_MODES } from './types.ts';

const API = 'https://www.googleapis.com/youtube/v3';
const UPLOAD = 'https://www.googleapis.com/upload/youtube/v3';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const SCOPES = [
  'https://www.googleapis.com/auth/youtube.upload',
  'https://www.googleapis.com/auth/youtube.readonly',
  'https://www.googleapis.com/auth/youtube.force-ssl',
  'https://www.googleapis.com/auth/yt-analytics.readonly',
];
const MONETARY_SCOPE = 'https://www.googleapis.com/auth/yt-analytics-monetary.readonly';

interface Token { access_token: string; refresh_token: string; expires_at: number; scope: string; channelId?: string }

export function tokenFile(channelId: string): string { return path.join(secretsDir(channelId), 'token.json'); }

function client(): { id: string; secret: string } {
  const id = process.env.GOOGLE_CLIENT_ID, secret = process.env.GOOGLE_CLIENT_SECRET;
  if (!id || !secret) throw new Error('GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET are not set. See README: Google OAuth and YouTube API setup.');
  return { id, secret };
}

function saveToken(channelId: string, t: Token): void {
  fs.mkdirSync(secretsDir(channelId), { recursive: true, mode: 0o700 });
  writeJson(tokenFile(channelId), t, 0o600);
  fs.chmodSync(tokenFile(channelId), 0o600);
}

// ---------------------------------------------------------------- OAuth connect

export async function connect(ctx: Ctx, ch: ChannelConfig): Promise<{ channelId: string; title: string }> {
  const { id, secret } = client();
  const verifier = crypto.randomBytes(48).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const state = crypto.randomBytes(16).toString('hex');
  const scopes = ch.analytics.includeRevenue ? [...SCOPES, MONETARY_SCOPE] : SCOPES;

  const { code, redirectUri } = await new Promise<{ code: string; redirectUri: string }>((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (u.pathname !== '/') { res.writeHead(404).end(); return; }
      const err = u.searchParams.get('error');
      const c = u.searchParams.get('code');
      res.writeHead(200, { 'content-type': 'text/plain' });
      if (err || !c || u.searchParams.get('state') !== state) {
        res.end('Authorisation failed. You can close this tab.');
        server.close(); reject(new Error(`OAuth failed: ${err ?? 'state mismatch or missing code'}`)); return;
      }
      res.end('YouTube connected. You can close this tab and return to the terminal.');
      server.close();
      resolve({ code: c, redirectUri: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
    });
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port;
      const url = `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
        client_id: id, redirect_uri: `http://127.0.0.1:${port}`, response_type: 'code', scope: scopes.join(' '),
        access_type: 'offline', prompt: 'consent', code_challenge: challenge, code_challenge_method: 'S256', state,
      })}`;
      ctx.log(`\nOpen this URL and sign in with the Google account that owns "${ch.name}" (choose the right brand channel):\n\n${url}\n`);
      try { spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { stdio: 'ignore', detached: true }).on('error', () => {}).unref(); } catch { /* print only */ }
    });
    setTimeout(() => { server.close(); reject(new Error('timed out waiting for the OAuth redirect (5 min)')); }, 5 * 60_000).unref();
  });

  const tok = await requestJson<{ access_token: string; refresh_token?: string; expires_in: number; scope: string }>(ctx, TOKEN_URL, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, client_id: id, client_secret: secret, redirect_uri: redirectUri, grant_type: 'authorization_code', code_verifier: verifier }),
  }, { label: 'Google OAuth token' });
  if (!tok.refresh_token) throw new Error('Google returned no refresh token. Remove the app at https://myaccount.google.com/permissions and connect again.');
  const mine = await myChannels(ctx, tok.access_token);
  if (mine.length === 0) throw new Error('this Google account has no YouTube channel');
  const target = ch.youtube.channelId ? mine.find((c) => c.id === ch.youtube.channelId) : mine[0];
  if (!target) {
    throw new Error(`signed-in account manages ${mine.map((c) => `${c.title} (${c.id})`).join(', ')}, not the configured ${ch.youtube.channelId}. Nothing was saved. Sign in with the right account/brand channel.`);
  }
  saveToken(ch.id, { access_token: tok.access_token, refresh_token: tok.refresh_token, expires_at: Date.now() + tok.expires_in * 1000, scope: tok.scope, channelId: target.id });
  return { channelId: target.id, title: target.title };
}

export async function accessToken(ctx: Ctx, channelId: string): Promise<string> {
  const f = tokenFile(channelId);
  if (!fs.existsSync(f)) throw new Error(`YouTube is not connected for ${channelId}. Run: npm run youtube:connect -- ${channelId}`);
  const t = readJson<Token>(f);
  if (t.expires_at - 60_000 > ctx.now().getTime()) return t.access_token;
  const { id, secret } = client();
  const r = await requestJson<{ access_token: string; expires_in: number; scope?: string }>(ctx, TOKEN_URL, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: id, client_secret: secret, refresh_token: t.refresh_token, grant_type: 'refresh_token' }),
  }, { label: 'Google OAuth refresh' });
  saveToken(channelId, { ...t, access_token: r.access_token, expires_at: ctx.now().getTime() + r.expires_in * 1000, scope: r.scope ?? t.scope });
  return r.access_token;
}

export async function myChannels(ctx: Ctx, token: string): Promise<{ id: string; title: string; uploads?: string }[]> {
  const r = await requestJson<{ items?: { id: string; snippet: { title: string }; contentDetails?: { relatedPlaylists?: { uploads?: string } } }[] }>(
    ctx, `${API}/channels?part=id,snippet,contentDetails&mine=true`, { headers: { authorization: `Bearer ${token}` } }, { label: 'YouTube channels.list' });
  return (r.items ?? []).map((i) => ({ id: i.id, title: i.snippet.title, uploads: i.contentDetails?.relatedPlaylists?.uploads }));
}

/** The OAuth account must manage exactly the channel configured in channel.json. */
export async function verifyChannel(ctx: Ctx, ch: ChannelConfig, token: string): Promise<{ id: string; title: string; uploads?: string }> {
  if (!ch.youtube.channelId) throw new Error(`youtube.channelId is empty for ${ch.id}; run youtube:connect first`);
  const mine = await myChannels(ctx, token);
  const hit = mine.find((c) => c.id === ch.youtube.channelId);
  if (!hit) throw new Error(`connected account is ${mine.map((c) => c.id).join(', ') || 'no channel'}, not ${ch.youtube.channelId}: refusing to upload`);
  return hit;
}

// ---------------------------------------------------------------- publish checks (pure)

export interface PublishPlan { mode: PublishMode; privacyStatus: 'private' | 'unlisted' | 'public'; publishAt?: string }

export function planPublish(p: { job: Job; ch: ChannelConfig; factory: FactoryConfig; now: Date; mode?: PublishMode; at?: string; confirmPublic?: boolean; finalExists: boolean; dryRun?: boolean }): { plan?: PublishPlan; errors: string[] } {
  const errors: string[] = [];
  const { job, ch } = p;
  const mode = p.mode ?? ch.youtube.publishingMode;
  if (!PUBLISH_MODES.includes(mode)) errors.push(`unknown publishing mode "${mode}"`);
  if (job.youtube?.videoId) errors.push(`already uploaded as ${job.youtube.videoId}; duplicate uploads are blocked`);
  if (!['ready', 'uploading'].includes(job.status)) errors.push(`job is "${job.status}"; only "ready" jobs can be published`);
  if (ch.approval.script && !job.approvals.script) errors.push('script approval is required but missing');
  if (ch.approval.video && !job.approvals.video) errors.push('video approval is required but missing');
  if (job.mock && !p.dryRun) errors.push(`job contains mocked (dry-run) steps: ${job.mockSteps.join(', ')}; mock output can never be uploaded`);
  if (!p.finalExists) errors.push('final.mp4 is missing');
  if ((mode === 'public' || mode === 'scheduled') && !ch.youtube.allowPublicPublishing && !p.confirmPublic) {
    errors.push(`mode "${mode}" makes the video public; set youtube.allowPublicPublishing=true in channel.json or pass --confirm-public`);
  }
  let publishAt: string | undefined;
  if (mode === 'scheduled') {
    if (!p.at) errors.push('scheduled mode needs a publish time (--at "YYYY-MM-DD HH:MM")');
    else {
      try {
        const t = parsePublishTime(p.at, ch.timezone);
        const lead = p.factory.scheduler.minPublishLeadMinutes;
        if (t.getTime() < p.now.getTime() + lead * 60_000) errors.push(`publish time ${t.toISOString()} is in the past or less than ${lead} min away; refusing (YouTube would publish immediately)`);
        else publishAt = t.toISOString();
      } catch (e) { errors.push((e as Error).message); }
    }
  } else if (p.at) errors.push('--at is only valid with --mode scheduled');
  if (errors.length) return { errors };
  return { errors, plan: { mode, privacyStatus: mode === 'scheduled' ? 'private' : (mode as 'private' | 'unlisted' | 'public'), publishAt } };
}

export function videoResource(meta: { title: string; description: string; tags?: string[]; categoryId?: string }, ch: ChannelConfig, plan: PublishPlan) {
  const tags = [...new Set([...(meta.tags ?? []), ...ch.youtube.defaultTags])];
  return {
    snippet: {
      title: meta.title.slice(0, 100), description: meta.description.slice(0, 5000), tags,
      categoryId: meta.categoryId ?? ch.youtube.categoryId, defaultLanguage: langCode(ch.language), defaultAudioLanguage: langCode(ch.language),
    },
    status: {
      privacyStatus: plan.privacyStatus,
      ...(plan.publishAt ? { publishAt: plan.publishAt } : {}),
      selfDeclaredMadeForKids: ch.youtube.madeForKids,
      containsSyntheticMedia: ch.youtube.containsSyntheticMedia,
      embeddable: true,
    },
  };
}

const LANGS: Record<string, string> = { english: 'en', hindi: 'hi', malayalam: 'ml', tamil: 'ta', spanish: 'es', french: 'fr', german: 'de', portuguese: 'pt', arabic: 'ar' };
export function langCode(language: string): string { return LANGS[language.toLowerCase()] ?? (language.length === 2 ? language.toLowerCase() : 'en'); }

// ---------------------------------------------------------------- resumable upload with reconciliation

interface UploadState { uploadUrl?: string; uploadStartedAt?: string }
type Persist = (s: UploadState) => void;
interface VideoRes { id: string; status?: { uploadStatus?: string; privacyStatus?: string; publishAt?: string } }

async function probeSession(ctx: Ctx, token: string, url: string, size: number): Promise<{ done?: VideoRes; offset?: number; expired?: boolean }> {
  const res = await request(ctx, url, { method: 'PUT', headers: { authorization: `Bearer ${token}`, 'content-length': '0', 'content-range': `bytes */${size}` } }, { label: 'YouTube upload status', retries: 2 });
  if (res.status === 200 || res.status === 201) return { done: (await res.json()) as VideoRes };
  if (res.status === 308) {
    const range = res.headers.get('range');
    return { offset: range ? Number(range.split('-')[1]) + 1 : 0 };
  }
  if (res.status === 404 || res.status === 410) return { expired: true };
  throw new HttpError('YouTube upload status', res.status, await res.text());
}

/** Look for a video with this title uploaded since `since` (recovers from a lost response). */
export async function findRecentUpload(ctx: Ctx, token: string, uploadsPlaylist: string | undefined, title: string, since: Date): Promise<string | null> {
  if (!uploadsPlaylist) return null;
  const r = await requestJson<{ items?: { snippet: { title: string; publishedAt: string }; contentDetails: { videoId: string } }[] }>(
    ctx, `${API}/playlistItems?part=snippet,contentDetails&maxResults=25&playlistId=${encodeURIComponent(uploadsPlaylist)}`,
    { headers: { authorization: `Bearer ${token}` } }, { label: 'YouTube playlistItems.list' });
  const hit = (r.items ?? []).find((i) => i.snippet.title === title && Date.parse(i.snippet.publishedAt) >= since.getTime() - 120_000);
  return hit?.contentDetails.videoId ?? null;
}

export async function resumableUpload(ctx: Ctx, p: {
  token: string; file: string; resource: ReturnType<typeof videoResource>; state: UploadState; persist: Persist; uploadsPlaylist?: string;
}): Promise<VideoRes> {
  const size = fs.statSync(p.file).size;
  const auth = { authorization: `Bearer ${p.token}` };
  let offset = 0;
  if (p.state.uploadUrl) {
    const st = await probeSession(ctx, p.token, p.state.uploadUrl, size);
    if (st.done) return st.done;
    if (st.expired) {
      const found = await findRecentUpload(ctx, p.token, p.uploadsPlaylist, p.resource.snippet.title, new Date(p.state.uploadStartedAt ?? 0));
      if (found) return { id: found };
      p.state = {};
      p.persist(p.state);
    } else offset = st.offset ?? 0;
  }
  if (!p.state.uploadUrl) {
    const res = await request(ctx, `${UPLOAD}/videos?uploadType=resumable&part=snippet,status`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json; charset=UTF-8', 'x-upload-content-length': String(size), 'x-upload-content-type': 'video/mp4' },
      body: JSON.stringify(p.resource),
    }, { label: 'YouTube upload init', retries: 2 });
    if (!res.ok) throw new HttpError('YouTube upload init', res.status, await res.text());
    const loc = res.headers.get('location');
    if (!loc) throw new Error('YouTube upload init returned no session URL');
    p.state = { uploadUrl: loc, uploadStartedAt: ctx.now().toISOString() };
    p.persist(p.state);
  }
  const buf = fs.readFileSync(p.file);
  for (let attempt = 0; attempt < 6; attempt++) {
    let res: Response | null = null;
    try {
      res = await request(ctx, p.state.uploadUrl!, {
        method: 'PUT',
        headers: { ...auth, 'content-type': 'video/mp4', ...(offset > 0 ? { 'content-range': `bytes ${offset}-${size - 1}/${size}` } : {}) },
        body: offset > 0 ? buf.subarray(offset) : buf,
      }, { label: 'YouTube upload', retries: 0 });
    } catch { res = null; }
    if (res && (res.status === 200 || res.status === 201)) return (await res.json()) as VideoRes;
    if (res && res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) throw new HttpError('YouTube upload', res.status, await res.text());
    await new Promise((r) => setTimeout(r, Math.min(30_000, 1000 * 2 ** attempt)));
    const st = await probeSession(ctx, p.token, p.state.uploadUrl!, size);
    if (st.done) return st.done;
    if (st.expired) throw new Error('upload session expired mid-upload; run publish again (it will reconcile before re-uploading)');
    offset = st.offset ?? 0;
  }
  throw new Error('upload did not complete after 6 attempts; run publish again to resume');
}

// ---------------------------------------------------------------- thumbnails, captions, status

export async function setThumbnail(ctx: Ctx, token: string, videoId: string, file: string): Promise<void> {
  const type = file.endsWith('.png') ? 'image/png' : 'image/jpeg';
  await requestJson(ctx, `${UPLOAD}/thumbnails/set?videoId=${encodeURIComponent(videoId)}&uploadType=media`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': type }, body: fs.readFileSync(file),
  }, { label: 'YouTube thumbnails.set', retries: 1 });
}

export async function insertCaptions(ctx: Ctx, token: string, videoId: string, srtFile: string, language: string): Promise<void> {
  const boundary = `yf${crypto.randomBytes(8).toString('hex')}`;
  const meta = JSON.stringify({ snippet: { videoId, language, name: '', isDraft: false } });
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`),
    fs.readFileSync(srtFile),
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  await requestJson(ctx, `${UPLOAD}/captions?part=snippet&uploadType=multipart`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': `multipart/related; boundary=${boundary}` }, body,
  }, { label: 'YouTube captions.insert', retries: 1 });
}

export async function videoStatus(ctx: Ctx, token: string, videoId: string) {
  const r = await requestJson<{ items?: { id: string; status: Record<string, unknown>; processingDetails?: Record<string, unknown> }[] }>(
    ctx, `${API}/videos?part=status,processingDetails&id=${encodeURIComponent(videoId)}`, { headers: { authorization: `Bearer ${token}` } }, { label: 'YouTube videos.list' });
  return r.items?.[0] ?? null;
}

// ---------------------------------------------------------------- high level

export async function publishJob(ctx: Ctx, ch: ChannelConfig, factory: FactoryConfig, job: Job, opts: { mode?: PublishMode; at?: string; confirmPublic?: boolean; slotKey?: string } = {}): Promise<string> {
  const dir = jobDir(ch.id, job.id);
  const final = path.join(dir, 'final.mp4');
  const { plan, errors } = planPublish({ job, ch, factory, now: ctx.now(), mode: opts.mode, at: opts.at, confirmPublic: opts.confirmPublic, finalExists: fs.existsSync(final), dryRun: ctx.dryRun });
  if (!plan) throw new Error(`cannot publish ${job.id}:\n  - ${errors.join('\n  - ')}`);
  const meta = readJson<{ title: string; description: string; tags?: string[]; categoryId?: string }>(path.join(dir, 'metadata.json'));
  const resource = videoResource(meta, ch, plan);
  if (ctx.dryRun) {
    const msg = `DRY RUN (no YouTube call): would upload ${job.id} "${resource.snippet.title}" as ${plan.privacyStatus}${plan.publishAt ? ` with publishAt ${plan.publishAt}` : ''}`;
    ctx.log(msg);
    return msg;
  }
  const token = await accessToken(ctx, ch.id);
  const me = await verifyChannel(ctx, ch, token);
  job.schedule = { slotKey: opts.slotKey ?? job.schedule?.slotKey, publishAt: plan.publishAt };
  job.youtube = { ...(job.youtube ?? {}), privacyStatus: plan.privacyStatus, publishAt: plan.publishAt };
  setStatus(ctx, job, 'uploading', `uploading as ${plan.privacyStatus}${plan.publishAt ? ` (publishAt ${plan.publishAt})` : ''}`);

  const video = await resumableUpload(ctx, {
    token, file: final, resource, uploadsPlaylist: me.uploads,
    state: { uploadUrl: job.youtube.uploadUrl, uploadStartedAt: job.youtube.uploadStartedAt },
    persist: (s) => { job.youtube = { ...job.youtube, uploadUrl: s.uploadUrl, uploadStartedAt: s.uploadStartedAt }; saveJob(ctx, job); },
  });
  job.youtube = { ...job.youtube, videoId: video.id, uploadUrl: undefined, publishedAt: plan.publishAt ? undefined : ctx.now().toISOString(), warnings: [] };
  setStatus(ctx, job, plan.publishAt ? 'scheduled' : 'published', `uploaded: https://youtu.be/${video.id} (${plan.privacyStatus})`);

  const thumb = ['thumbnail.png', 'thumbnail.jpg'].map((n) => path.join(dir, n)).find((f) => fs.existsSync(f));
  if (thumb) {
    try { await setThumbnail(ctx, token, video.id, thumb); job.youtube.thumbnailUploaded = true; } catch (e) { job.youtube.warnings!.push(`thumbnail: ${(e as Error).message}`); }
  }
  const srt = path.join(dir, 'captions.srt');
  if (ch.youtube.uploadCaptions && fs.existsSync(srt)) {
    try { await insertCaptions(ctx, token, video.id, srt, langCode(ch.language)); job.youtube.captionsUploaded = true; } catch (e) { job.youtube.warnings!.push(`captions: ${(e as Error).message}`); }
  }
  saveJob(ctx, job);
  return `uploaded https://youtu.be/${video.id} as ${plan.privacyStatus}${plan.publishAt ? `, scheduled for ${plan.publishAt}` : ''}`;
}

