// Daily analytics: public metrics (Data API) + owner metrics (Analytics API), saved as
// dated JSON, summarised deterministically (baselines, age-matched comparisons, breakouts),
// then written up as a Markdown report. Metrics that are not available are listed, never invented.
import fs from 'node:fs';
import path from 'node:path';
import { channelData, jobDir } from './config.ts';
import type { Ctx } from './context.ts';
import { HttpError, requestJson } from './net.ts';
import { listJobs, readJson, writeFileAtomic, writeJson } from './storage.ts';
import type { ChannelConfig, FormatId, Job } from './types.ts';
import { accessToken, myChannels } from './youtube.ts';

const DATA = 'https://www.googleapis.com/youtube/v3';
const ANALYTICS = 'https://youtubeanalytics.googleapis.com/v2/reports';
export const OWNER_METRICS = ['views', 'engagedViews', 'estimatedMinutesWatched', 'averageViewDuration', 'averageViewPercentage', 'likes', 'comments', 'shares', 'subscribersGained', 'subscribersLost'];

export interface VideoRow {
  videoId: string;
  title: string;
  publishedAt: string;
  durationSeconds: number;
  format: FormatId;
  formatSource: 'job' | 'inferred-from-duration';
  jobId?: string;
  public: { views?: number; likes?: number; comments?: number };
  owner: Record<string, number>;
  job?: { topicCategory?: string; hookType?: string; scriptApproach?: string; strategyVersion?: number; experimentId?: string; animationSkill?: string };
}
export interface Snapshot {
  fetchedAt: string;
  channelId: string;
  sources: { public: string; owner: string };
  ownerWindow?: { startDate: string; endDate: string };
  freshness: string;
  channel: { subscribers?: number; views?: number; videoCount?: number; hiddenSubscriberCount?: boolean };
  daily: { day: string; views?: number; estimatedMinutesWatched?: number; subscribersGained?: number }[];
  videos: VideoRow[];
  unavailable: string[];
  mock?: boolean;
}

const isoDuration = (d: string) => {
  const m = d.match(/P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
  return m ? (+(m[1] ?? 0)) * 86400 + (+(m[2] ?? 0)) * 3600 + (+(m[3] ?? 0)) * 60 + (+(m[4] ?? 0)) : 0;
};

async function report(ctx: Ctx, token: string, params: Record<string, string>): Promise<{ columnHeaders: { name: string }[]; rows?: (string | number)[][] }> {
  return requestJson(ctx, `${ANALYTICS}?${new URLSearchParams({ ids: 'channel==MINE', ...params })}`, { headers: { authorization: `Bearer ${token}` } }, { label: 'YouTube Analytics reports.query' });
}

/** Query with graceful fallback: if a metric is rejected, retry without the optional ones and record what was unavailable. */
async function reportWithFallback(ctx: Ctx, token: string, params: Record<string, string>, metrics: string[], required: string[], unavailable: string[]) {
  try { return await report(ctx, token, { ...params, metrics: metrics.join(',') }); } catch (e) {
    if (!(e instanceof HttpError) || e.status !== 400) throw e;
    const dropped = metrics.filter((m) => !required.includes(m));
    unavailable.push(...dropped.map((m) => `${m} (${params.dimensions ?? 'channel'} report rejected it: ${e.message.slice(0, 120)})`));
    return report(ctx, token, { ...params, metrics: required.join(',') });
  }
}

export async function fetchSnapshot(ctx: Ctx, ch: ChannelConfig): Promise<Snapshot> {
  const now = ctx.now();
  const jobs = listJobs(ch.id);
  if (ctx.dryRun) return mockSnapshot(ctx, ch, jobs);
  const token = await accessToken(ctx, ch.id);
  const unavailable: string[] = [];
  const mine = (await myChannels(ctx, token)).find((c) => c.id === ch.youtube.channelId);
  if (!mine) throw new Error(`connected account does not manage ${ch.youtube.channelId}`);

  const chStats = await requestJson<{ items?: { statistics: { subscriberCount?: string; viewCount?: string; videoCount?: string; hiddenSubscriberCount?: boolean } }[] }>(
    ctx, `${DATA}/channels?part=statistics&id=${ch.youtube.channelId}`, { headers: { authorization: `Bearer ${token}` } }, { label: 'YouTube channels.list' });
  const st = chStats.items?.[0]?.statistics ?? {};

  // Recent uploads (up to 50) + every video this framework uploaded.
  const ids = new Set(jobs.map((j) => j.youtube?.videoId).filter(Boolean) as string[]);
  if (mine.uploads) {
    const pl = await requestJson<{ items?: { contentDetails: { videoId: string } }[] }>(ctx, `${DATA}/playlistItems?part=contentDetails&maxResults=50&playlistId=${mine.uploads}`, { headers: { authorization: `Bearer ${token}` } }, { label: 'YouTube playlistItems.list' });
    for (const i of pl.items ?? []) ids.add(i.contentDetails.videoId);
  }
  const videos: VideoRow[] = [];
  const idList = [...ids];
  for (let k = 0; k < idList.length; k += 50) {
    const r = await requestJson<{ items?: { id: string; snippet: { title: string; publishedAt: string }; contentDetails: { duration: string }; statistics: { viewCount?: string; likeCount?: string; commentCount?: string } }[] }>(
      ctx, `${DATA}/videos?part=snippet,contentDetails,statistics&id=${idList.slice(k, k + 50).join(',')}`, { headers: { authorization: `Bearer ${token}` } }, { label: 'YouTube videos.list' });
    for (const v of r.items ?? []) {
      const job = jobs.find((j) => j.youtube?.videoId === v.id);
      const dur = isoDuration(v.contentDetails.duration);
      videos.push({
        videoId: v.id, title: v.snippet.title, publishedAt: v.snippet.publishedAt, durationSeconds: dur,
        format: job?.format ?? (dur <= 180 ? 'shorts' : 'longForm'), formatSource: job ? 'job' : 'inferred-from-duration', jobId: job?.id,
        public: { views: num(v.statistics.viewCount), likes: num(v.statistics.likeCount), comments: num(v.statistics.commentCount) },
        owner: {}, job: job ? jobMeta(ch, job) : undefined,
      });
    }
  }

  const endDate = now.toISOString().slice(0, 10);
  const startDate = videos.reduce((m, v) => (v.publishedAt.slice(0, 10) < m ? v.publishedAt.slice(0, 10) : m), new Date(now.getTime() - 90 * 86400_000).toISOString().slice(0, 10));
  const metrics = [...OWNER_METRICS, ...(ch.analytics.includeRevenue ? ['estimatedRevenue'] : [])];
  const byVideo = await reportWithFallback(ctx, token, { startDate, endDate, dimensions: 'video', sort: '-views', maxResults: '200' }, metrics,
    ['views', 'estimatedMinutesWatched', 'averageViewDuration', 'averageViewPercentage', 'likes', 'comments', 'shares', 'subscribersGained', 'subscribersLost'], unavailable);
  const cols = byVideo.columnHeaders.map((c) => c.name);
  for (const row of byVideo.rows ?? []) {
    const v = videos.find((x) => x.videoId === row[0]);
    if (!v) continue;
    cols.forEach((c, i) => { if (i > 0) v.owner[c] = Number(row[i]); });
  }
  for (const m of metrics) if (!cols.includes(m) && !unavailable.some((u) => u.startsWith(m))) unavailable.push(`${m} (not returned)`);

  const dStart = new Date(now.getTime() - 28 * 86400_000).toISOString().slice(0, 10);
  const daily = await reportWithFallback(ctx, token, { startDate: dStart, endDate, dimensions: 'day', sort: 'day' }, ['views', 'estimatedMinutesWatched', 'subscribersGained'], ['views'], unavailable);
  const dcols = daily.columnHeaders.map((c) => c.name);

  unavailable.push('audience retention curves (not fetched: needs per-video audienceRetention reports)', 'Shorts swipe-away / "stayed to watch" rate (not available in the YouTube Analytics API)', 'impressions and click-through rate (not available in the YouTube Analytics API)');
  return {
    fetchedAt: now.toISOString(), channelId: ch.youtube.channelId,
    sources: { public: 'YouTube Data API v3 (public statistics)', owner: 'YouTube Analytics API v2 (owner-only, channel==MINE)' },
    ownerWindow: { startDate, endDate },
    freshness: 'Owner analytics usually lag 1-3 days behind public counters; today and yesterday may be incomplete.',
    channel: { subscribers: num(st.subscriberCount), views: num(st.viewCount), videoCount: num(st.videoCount), hiddenSubscriberCount: st.hiddenSubscriberCount },
    daily: (daily.rows ?? []).map((r) => Object.fromEntries(dcols.map((c, i) => [c === 'day' ? 'day' : c, i === 0 ? r[i] : Number(r[i])]))) as Snapshot['daily'],
    videos, unavailable,
  };
}

const num = (s?: string) => (s === undefined ? undefined : Number(s));

function jobMeta(ch: ChannelConfig, job: Job): VideoRow['job'] {
  let md: Record<string, string> = {};
  try { md = readJson(path.join(jobDir(ch.id, job.id), 'metadata.json')); } catch { /* ignore */ }
  return { topicCategory: md.topicCategory, hookType: md.hookType, scriptApproach: md.scriptApproach, strategyVersion: job.strategyVersion, experimentId: job.experimentId, animationSkill: ch.animationSkill };
}

function mockSnapshot(ctx: Ctx, ch: ChannelConfig, jobs: Job[]): Snapshot {
  return {
    fetchedAt: ctx.now().toISOString(), channelId: ch.youtube.channelId || 'MOCK', mock: true,
    sources: { public: 'MOCK (dry-run: no API call)', owner: 'MOCK (dry-run: no API call)' },
    freshness: 'MOCK data for a dry run. Nothing here is real.',
    channel: {}, daily: [],
    videos: jobs.filter((j) => j.youtube?.videoId).map((j) => ({ videoId: j.youtube!.videoId!, title: j.topic, publishedAt: j.youtube?.publishedAt ?? j.createdAt, durationSeconds: 0, format: j.format, formatSource: 'job', jobId: j.id, public: {}, owner: {} })),
    unavailable: ['everything (dry-run)'],
  };
}

// ---------------------------------------------------------------- summary (deterministic)

export const AGE_BUCKETS = [1, 3, 7, 28];

export interface Summary {
  date: string;
  mock?: boolean;
  formats: Record<FormatId, { videos: number; medianViewsAtAge: Record<string, number | null> }>;
  videos: (VideoRow & { ageDays: number; viewsAtAge: Record<string, number | null>; breakout: boolean; subsPer1kViews: number | null; likesPer1kViews: number | null })[];
  notes: string[];
}

const median = (xs: number[]) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

/** Views closest to an age bucket, from saved daily snapshots (age-matched comparison). */
export function viewsAtAge(history: Snapshot[], videoId: string, publishedAt: string, ageDays: number): number | null {
  let best: { d: number; v: number } | null = null;
  for (const s of history) {
    const v = s.videos.find((x) => x.videoId === videoId);
    const views = v?.public.views ?? v?.owner.views;
    if (views === undefined) continue;
    const age = (Date.parse(s.fetchedAt) - Date.parse(publishedAt)) / 86400_000;
    const d = Math.abs(age - ageDays);
    if (d <= Math.max(0.5, ageDays * 0.25) && (!best || d < best.d)) best = { d, v: views };
  }
  return best?.v ?? null;
}

export function summarize(snap: Snapshot, history: Snapshot[]): Summary {
  const all = [...history.filter((h) => h.fetchedAt !== snap.fetchedAt), snap];
  const now = Date.parse(snap.fetchedAt);
  const rows = snap.videos.map((v) => {
    const ageDays = Math.round(((now - Date.parse(v.publishedAt)) / 86400_000) * 10) / 10;
    const views = v.public.views ?? v.owner.views ?? 0;
    const at: Record<string, number | null> = {};
    for (const b of AGE_BUCKETS) at[`d${b}`] = ageDays >= b ? viewsAtAge(all, v.videoId, v.publishedAt, b) : null;
    const subs = v.owner.subscribersGained;
    return { ...v, ageDays, viewsAtAge: at, breakout: false, subsPer1kViews: subs !== undefined && views > 0 ? Math.round((subs / views) * 10000) / 10 : null, likesPer1kViews: v.public.likes !== undefined && views > 0 ? Math.round((v.public.likes / views) * 10000) / 10 : null };
  });
  const formats = {} as Summary['formats'];
  for (const f of ['shorts', 'longForm'] as FormatId[]) {
    const fr = rows.filter((r) => r.format === f);
    const med: Record<string, number | null> = {};
    for (const b of AGE_BUCKETS) med[`d${b}`] = median(fr.map((r) => r.viewsAtAge[`d${b}`]).filter((x): x is number => x !== null));
    formats[f] = { videos: fr.length, medianViewsAtAge: med };
    for (const r of fr) {
      // breakout: >= 3x the format median at the same age, with at least 3 comparable videos
      for (const b of AGE_BUCKETS) {
        const k = `d${b}`, m = med[k], v = r.viewsAtAge[k];
        const n = fr.filter((x) => x.viewsAtAge[k] !== null).length;
        if (m && v !== null && n >= 3 && v >= 3 * m) r.breakout = true;
      }
    }
  }
  const notes = [
    'Age-matched comparisons use the daily snapshots saved by this tool; they fill in as history accumulates.',
    'Breakout = at least 3x the format median at the same age, with at least 3 comparable videos.',
    'Correlation is not causation: treat patterns as hypotheses to test.',
  ];
  return { date: snap.fetchedAt.slice(0, 10), mock: snap.mock, formats, videos: rows, notes };
}

export function loadHistory(channelId: string): Snapshot[] {
  const dir = path.join(channelData(channelId), 'analytics');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort().map((f) => readJson<Snapshot>(path.join(dir, f)));
}

export function markdownReport(ch: ChannelConfig, snap: Snapshot, sum: Summary): string {
  const fmtN = (n: number | null | undefined) => (n === null || n === undefined ? 'n/a' : Number.isInteger(n) ? n.toLocaleString('en-US') : n.toFixed(1));
  const byViews = [...sum.videos].sort((a, b) => (b.public.views ?? 0) - (a.public.views ?? 0));
  const table = (rows: typeof sum.videos) => [
    '| Video | Format | Age (d) | Views | Engaged | AVD (s) | AVP % | Subs + | Subs/1K | Likes/1K | Breakout |',
    '|---|---|---|---|---|---|---|---|---|---|---|',
    ...rows.map((v) => `| ${v.title.replace(/\|/g, '/').slice(0, 60)} | ${v.format}${v.formatSource === 'job' ? '' : '*'} | ${v.ageDays} | ${fmtN(v.public.views)} | ${fmtN(v.owner.engagedViews)} | ${fmtN(v.owner.averageViewDuration)} | ${fmtN(v.owner.averageViewPercentage)} | ${fmtN(v.owner.subscribersGained)} | ${fmtN(v.subsPer1kViews)} | ${fmtN(v.likesPer1kViews)} | ${v.breakout ? 'YES' : ''} |`),
  ].join('\n');
  const recent = sum.videos.filter((v) => v.ageDays <= 14).sort((a, b) => a.ageDays - b.ageDays);
  return [
    `# ${ch.name}: analytics report ${sum.date}${snap.mock ? ' (MOCK DATA, dry-run)' : ''}`,
    '',
    '## Channel overview',
    '',
    `- Subscribers: ${snap.channel.hiddenSubscriberCount ? 'hidden' : fmtN(snap.channel.subscribers)} (public, rounded by YouTube)`,
    `- Lifetime views: ${fmtN(snap.channel.views)}; videos: ${fmtN(snap.channel.videoCount)}`,
    `- Last 28 days (owner): ${fmtN(snap.daily.reduce((s, d) => s + (d.views ?? 0), 0))} views, ${fmtN(snap.daily.reduce((s, d) => s + (d.subscribersGained ?? 0), 0))} subscribers gained`,
    '',
    '## Baselines (median views at the same age)',
    '',
    '| Format | Videos | Day 1 | Day 3 | Day 7 | Day 28 |',
    '|---|---|---|---|---|---|',
    ...(['shorts', 'longForm'] as FormatId[]).map((f) => `| ${f} | ${sum.formats[f].videos} | ${AGE_BUCKETS.map((b) => fmtN(sum.formats[f].medianViewsAtAge[`d${b}`])).join(' | ')} |`),
    '',
    '## Recent videos (last 14 days)',
    '',
    recent.length ? table(recent) : '_none_',
    '',
    '## Best performing (by views)',
    '',
    byViews.length ? table(byViews.slice(0, 5)) : '_none_',
    '',
    '## Underperforming (lowest views, older than 3 days)',
    '',
    (() => { const u = byViews.filter((v) => v.ageDays > 3).slice(-5).reverse(); return u.length ? table(u) : '_none_'; })(),
    '',
    '## Potential breakouts',
    '',
    sum.videos.filter((v) => v.breakout).map((v) => `- ${v.title} (${v.format}, ${v.ageDays} d)`).join('\n') || '_none detected (or not enough comparable history yet)_',
    '',
    '## Recommended actions',
    '',
    '_See the insights file written by the analyze-channel step (reports/<date>-insights.md), if it ran._',
    '',
    '## Data sources and limitations',
    '',
    `- Public metrics: ${snap.sources.public}`,
    `- Owner metrics: ${snap.sources.owner}${snap.ownerWindow ? ` (window ${snap.ownerWindow.startDate} to ${snap.ownerWindow.endDate})` : ''}`,
    `- Freshness: ${snap.freshness}`,
    '- `*` after the format = inferred from duration (<= 180 s = Shorts), not from a production record.',
    ...snap.unavailable.map((u) => `- Unavailable: ${u}`),
    ...sum.notes.map((n) => `- ${n}`),
    '',
  ].join('\n');
}

export function saveAnalytics(ch: ChannelConfig, snap: Snapshot): { snapshotFile: string; summaryFile: string; reportFile: string; summary: Summary } {
  const date = snap.fetchedAt.slice(0, 10);
  const base = channelData(ch.id);
  const suffix = snap.mock ? '.mock' : '';
  const snapshotFile = path.join(base, 'analytics', `${date}${suffix}.json`);
  writeJson(snapshotFile, snap);
  const summary = summarize(snap, snap.mock ? [] : loadHistory(ch.id));
  const summaryFile = path.join(base, 'analytics', `${date}${suffix}.summary.json`);
  writeJson(summaryFile, summary);
  const reportFile = path.join(base, 'reports', `${date}${suffix}.md`);
  writeFileAtomic(reportFile, markdownReport(ch, snap, summary));
  return { snapshotFile, summaryFile, reportFile, summary };
}
