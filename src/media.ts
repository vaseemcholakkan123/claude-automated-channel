// ffmpeg / ffprobe helpers (local processing only).
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Word } from './types.ts';

export function run(cmd: string, args: string[], opts: { timeoutMs?: number; input?: Buffer } = {}): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, args, { maxBuffer: 64 * 1024 * 1024, timeout: opts.timeoutMs ?? 30 * 60_000 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${cmd} failed: ${err.message}\n${String(stderr).split('\n').slice(-15).join('\n')}`));
      else resolve({ stdout: String(stdout), stderr: String(stderr) });
    });
    if (opts.input) child.stdin?.end(opts.input);
  });
}

export const ffmpeg = (args: string[], timeoutMs?: number) => run('ffmpeg', ['-hide_banner', '-nostdin', '-y', ...args], { timeoutMs });

export interface Probe { duration: number; width: number; height: number; fps: number; hasVideo: boolean; hasAudio: boolean; videoCodec?: string; audioCodec?: string }

export async function probe(file: string): Promise<Probe> {
  const { stdout } = await run('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file]);
  const j = JSON.parse(stdout) as { streams: Record<string, string | number>[]; format: { duration?: string } };
  const v = j.streams.find((s) => s.codec_type === 'video');
  const a = j.streams.find((s) => s.codec_type === 'audio');
  const rate = String(v?.avg_frame_rate ?? v?.r_frame_rate ?? '0/1').split('/').map(Number);
  return {
    duration: Number(j.format.duration ?? v?.duration ?? a?.duration ?? 0),
    width: Number(v?.width ?? 0), height: Number(v?.height ?? 0),
    fps: rate[1] ? Math.round((rate[0] / rate[1]) * 100) / 100 : 0,
    hasVideo: !!v, hasAudio: !!a,
    videoCodec: v?.codec_name as string | undefined, audioCodec: a?.codec_name as string | undefined,
  };
}

/** Final mux: video + narration (+ optional looped music bed), loudness-normalised. */
export async function muxFinal(p: {
  video: string; voice?: string; music?: string; musicDb?: number; out: string;
  audioIncluded: boolean; targetLufs: number; truePeakDb: number;
}): Promise<void> {
  const vp = await probe(p.video);
  const vcodec = vp.videoCodec === 'h264' ? ['-c:v', 'copy'] : ['-c:v', 'libx264', '-crf', '18', '-preset', 'medium', '-pix_fmt', 'yuv420p'];
  const norm = `loudnorm=I=${p.targetLufs}:TP=${p.truePeakDb - 0.5}:LRA=11,aresample=48000`;
  const args: string[] = ['-i', p.video];
  let filter: string;
  if (p.audioIncluded) {
    if (!vp.hasAudio) throw new Error('render-report says audioIncluded but the video has no audio stream');
    filter = `[0:a]${norm}[a]`;
  } else {
    if (!p.voice) throw new Error('no narration audio to mux');
    args.push('-i', p.voice);
    if (p.music) {
      args.push('-stream_loop', '-1', '-i', p.music);
      const db = p.musicDb ?? -19;
      filter = `[2:a]volume=${db}dB[m];[1:a][m]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,${norm}[a]`;
    } else {
      filter = `[1:a]${norm}[a]`;
    }
  }
  args.push('-filter_complex', filter, '-map', '0:v:0', '-map', '[a]', ...vcodec, '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart');
  if (!p.audioIncluded) args.push('-t', String(Math.max(vp.duration, 0.1)));
  args.push(p.out);
  await ffmpeg(args);
}

export interface Loudness { integratedLufs: number; truePeakDb: number }
export async function loudness(file: string): Promise<Loudness | null> {
  const { stderr } = await ffmpeg(['-i', file, '-af', 'ebur128=peak=true', '-f', 'null', '-']);
  const summary = stderr.slice(stderr.lastIndexOf('Summary:'));
  const i = summary.match(/I:\s+(-?[\d.]+|-inf)\s+LUFS/);
  const tp = summary.match(/True peak:\s+Peak:\s+(-?[\d.]+|-inf)\s+dBFS/);
  if (!i) return null;
  return { integratedLufs: Number(i[1]), truePeakDb: tp ? Number(tp[1]) : NaN };
}

export interface Span { start: number; end: number; duration: number }

function spans(text: string, startRe: RegExp, endRe: RegExp, totalDur: number): Span[] {
  const starts = [...text.matchAll(startRe)].map((m) => Number(m[1]));
  const ends = [...text.matchAll(endRe)].map((m) => Number(m[1]));
  return starts.map((s, k) => { const e = ends[k] ?? totalDur; return { start: s, end: e, duration: e - s }; });
}

export async function detectSilence(file: string, minSec: number, totalDur: number): Promise<Span[]> {
  const { stderr } = await ffmpeg(['-i', file, '-vn', '-af', `silencedetect=n=-45dB:d=${minSec}`, '-f', 'null', '-']);
  return spans(stderr, /silence_start:\s*(-?[\d.]+)/g, /silence_end:\s*([\d.]+)/g, totalDur);
}
export async function detectBlack(file: string, minSec: number): Promise<Span[]> {
  const { stderr } = await ffmpeg(['-i', file, '-an', '-vf', `blackdetect=d=${minSec}:pix_th=0.06:pic_th=0.98`, '-f', 'null', '-']);
  return [...stderr.matchAll(/black_start:([\d.]+)\s+black_end:([\d.]+)\s+black_duration:([\d.]+)/g)]
    .map((m) => ({ start: Number(m[1]), end: Number(m[2]), duration: Number(m[3]) }));
}
export async function detectFreeze(file: string, minSec: number, totalDur: number): Promise<Span[]> {
  const { stderr } = await ffmpeg(['-i', file, '-an', '-vf', `freezedetect=n=0.002:d=${minSec}`, '-f', 'null', '-']);
  return spans(stderr, /freeze_start:\s*([\d.]+)/g, /freeze_end:\s*([\d.]+)/g, totalDur);
}

/** N evenly spaced preview frames + one contact sheet (ffmpeg tile filter, no fonts needed). */
export async function previews(file: string, outDir: string, duration: number, count = 12): Promise<{ frames: string[]; sheet: string }> {
  fs.mkdirSync(outDir, { recursive: true });
  for (const f of fs.readdirSync(outDir)) if (/^frame_\d+\.jpg$/.test(f) || f === 'contact-sheet.jpg') fs.rmSync(path.join(outDir, f));
  const frames: string[] = [];
  for (let k = 0; k < count; k++) {
    const t = Math.min(duration - 0.05, ((k + 0.5) / count) * duration);
    const out = path.join(outDir, `frame_${String(k + 1).padStart(2, '0')}.jpg`);
    await ffmpeg(['-ss', t.toFixed(3), '-i', file, '-frames:v', '1', '-vf', 'scale=720:-2', '-q:v', '3', out]);
    frames.push(out);
  }
  const sheet = path.join(outDir, 'contact-sheet.jpg');
  const cols = 4, rows = Math.ceil(count / cols);
  await ffmpeg(['-framerate', '1', '-i', path.join(outDir, 'frame_%02d.jpg'), '-vf', `scale=320:-2,tile=${cols}x${rows}:padding=6:margin=6:color=0x202020`, '-frames:v', '1', '-q:v', '3', sheet]);
  return { frames, sheet };
}

// ---------------------------------------------------------------- captions

export function toSrtTime(t: number): string {
  const ms = Math.max(0, Math.round(t * 1000));
  const h = Math.floor(ms / 3600_000), m = Math.floor((ms % 3600_000) / 60_000), s = Math.floor((ms % 60_000) / 1000);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms % 1000).padStart(3, '0')}`;
}

/** Phrase-level captions: break at sentence punctuation, ~7 words or ~42 characters. */
export function wordsToSrt(words: Word[], maxWords = 7, maxChars = 42): string {
  const cues: { s: number; e: number; text: string }[] = [];
  let cur: Word[] = [];
  const flush = () => { if (cur.length) cues.push({ s: cur[0].s, e: cur[cur.length - 1].e, text: cur.map((w) => w.w).join(' ') }); cur = []; };
  for (const w of words) {
    const len = cur.map((x) => x.w).join(' ').length + w.w.length + 1;
    if (cur.length && (cur.length >= maxWords || len > maxChars)) flush();
    cur.push(w);
    if (/[.!?…]["')\]]?$/.test(w.w)) flush();
  }
  flush();
  return cues.map((c, i) => `${i + 1}\n${toSrtTime(c.s)} --> ${toSrtTime(Math.max(c.e, c.s + 0.3))}\n${c.text}\n`).join('\n');
}
