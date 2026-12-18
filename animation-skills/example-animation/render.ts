// Example animation renderer: dependency-free, fonts-free, works offline on macOS/Linux.
// Rasterises kinetic text cards in pure Node at low internal resolution and pipes raw
// RGB frames to ffmpeg, which upscales with nearest-neighbour (crisp pixel style).
//
// Usage:
//   node animation-skills/example-animation/render.ts --scenes scenes.json --out video.mp4 \
//        --width 1080 --height 1920 --fps 30 [--duration 42.5] [--pixel 4]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { glyph, GLYPH_H, GLYPH_W } from './font.ts';

export interface Scene { start: number; end: number; text: string; caption?: string; style?: 'slide' | 'type' | 'pop'; accent?: string }
export interface SceneFile { theme?: { background?: [string, string]; text?: string; accent?: string }; scenes: Scene[] }

type RGB = [number, number, number];
const hex = (h: string): RGB => {
  const m = h.replace('#', '').match(/^([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i);
  if (!m) throw new Error(`bad colour "${h}" (use #rrggbb)`);
  return [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)];
};
const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
const easeOut = (x: number) => 1 - (1 - clamp01(x)) ** 3;
const mix = (a: RGB, b: RGB, t: number): RGB => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

export function validateScenes(sf: SceneFile): string[] {
  const errs: string[] = [];
  if (!Array.isArray(sf.scenes) || sf.scenes.length === 0) return ['scenes: non-empty array required'];
  sf.scenes.forEach((s, i) => {
    if (!(typeof s.start === 'number' && typeof s.end === 'number' && s.end > s.start)) errs.push(`scenes[${i}]: need numeric start < end`);
    if (typeof s.text !== 'string') errs.push(`scenes[${i}].text: string required`);
    if (i > 0 && s.start < sf.scenes[i - 1].start) errs.push(`scenes[${i}]: scenes must be in time order`);
  });
  return errs;
}

function wrap(text: string, maxCols: number): string[] {
  const lines: string[] = [];
  let cur = '';
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if ((cur + ' ' + word).trim().length > maxCols && cur) { lines.push(cur); cur = word; } else cur = (cur + ' ' + word).trim();
  }
  if (cur) lines.push(cur);
  return lines.length ? lines : [''];
}

export async function render(sf: SceneFile, out: string, width: number, height: number, fps: number, duration?: number, pixel = 4): Promise<{ frames: number; duration: number }> {
  const errs = validateScenes(sf);
  if (errs.length) throw new Error(`invalid scenes: ${errs.join('; ')}`);
  if (width % pixel || height % pixel) throw new Error(`width/height must be divisible by --pixel ${pixel}`);
  const W = width / pixel, H = height / pixel;
  const bgA = hex(sf.theme?.background?.[0] ?? '#16112b'), bgB = hex(sf.theme?.background?.[1] ?? '#3a1f78');
  const fg = hex(sf.theme?.text ?? '#ffffff'), accentDefault = hex(sf.theme?.accent ?? '#ffd54a');
  const total = duration ?? Math.max(...sf.scenes.map((s) => s.end));
  const frames = Math.round(total * fps);

  // Pre-render one gradient background per scene (alternating direction for visual change).
  const bgs = sf.scenes.map((_, i) => {
    const buf = Buffer.alloc(W * H * 3);
    for (let y = 0; y < H; y++) {
      const t = i % 2 ? 1 - y / H : y / H;
      const c = mix(bgA, bgB, t * 0.85);
      for (let x = 0; x < W; x++) { const o = (y * W + x) * 3; buf[o] = c[0]; buf[o + 1] = c[1]; buf[o + 2] = c[2]; }
    }
    return buf;
  });

  const ff = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${W}x${H}`, '-r', String(fps), '-i', '-',
    '-vf', `scale=${width}:${height}:flags=neighbor`, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-r', String(fps), out], { stdio: ['pipe', 'inherit', 'inherit'] });
  const done = new Promise<void>((res, rej) => { ff.on('close', (c) => (c === 0 ? res() : rej(new Error(`ffmpeg exited ${c}`)))); ff.on('error', rej); });

  const frame = Buffer.alloc(W * H * 3);
  const rect = (x0: number, y0: number, w: number, h: number, c: RGB, a = 1) => {
    const xa = Math.max(0, Math.floor(x0)), ya = Math.max(0, Math.floor(y0));
    const xb = Math.min(W, Math.floor(x0 + w)), yb = Math.min(H, Math.floor(y0 + h));
    for (let y = ya; y < yb; y++) for (let x = xa; x < xb; x++) {
      const o = (y * W + x) * 3;
      frame[o] += (c[0] - frame[o]) * a; frame[o + 1] += (c[1] - frame[o + 1]) * a; frame[o + 2] += (c[2] - frame[o + 2]) * a;
    }
  };
  const drawText = (lines: string[], cy: number, s: number, c: RGB, a: number, reveal = Infinity) => {
    let shown = 0;
    const lh = (GLYPH_H + 2) * s;
    const y0 = cy - (lines.length * lh) / 2;
    lines.forEach((line, li) => {
      const x0 = (W - line.length * (GLYPH_W + 1) * s) / 2;
      [...line].forEach((ch, ci) => {
        if (shown++ >= reveal) return;
        const g = glyph(ch);
        for (let gy = 0; gy < GLYPH_H; gy++) for (let gx = 0; gx < GLYPH_W; gx++) {
          if (g[gy][gx]) rect(x0 + (ci * (GLYPH_W + 1) + gx) * s, y0 + li * lh + gy * s, s, s, c, a);
        }
      });
    });
  };

  for (let f = 0; f < frames; f++) {
    const t = f / fps;
    let si = sf.scenes.findIndex((s) => t >= s.start && t < s.end);
    if (si < 0) si = t < sf.scenes[0].start ? 0 : sf.scenes.length - 1;
    const sc = sf.scenes[si];
    const local = t - sc.start;
    bgs[si].copy(frame);
    if (si > 0 && local < 0.2) { // short background crossfade from the previous scene
      const prev = bgs[si - 1], k = 1 - local / 0.2;
      for (let o = 0; o < frame.length; o++) frame[o] += (prev[o] - frame[o]) * k;
    }
    const accent = sc.accent ? hex(sc.accent) : accentDefault;
    const style = sc.style ?? 'slide';
    const lines = wrap(sc.text, 16);
    const longest = Math.max(...lines.map((l) => l.length), 1);
    const s = Math.max(1, Math.min(10, Math.floor(Math.min((W * 0.86) / (longest * (GLYPH_W + 1)), (H * 0.36) / (lines.length * (GLYPH_H + 2))))));
    const p = easeOut(local / 0.4);
    const cy = H * 0.42 + (style === 'slide' ? (1 - p) * H * 0.06 : 0);
    const reveal = style === 'type' ? Math.floor(clamp01(local / Math.max(0.3, (sc.end - sc.start) * 0.45)) * sc.text.length) + 1 : Infinity;
    if (style === 'pop' && local < 0.5) rect(0, 0, W, H, accent, 0.18 * (1 - local / 0.5));
    drawText(lines, cy, s, fg, style === 'slide' ? p : 1, reveal);
    // accent underline grows in
    const barW = W * 0.5 * p;
    rect((W - barW) / 2, cy + (lines.length * (GLYPH_H + 2) * s) / 2 + s * 2, barW, Math.max(1, Math.round(s / 2)), accent);
    if (sc.caption) {
      const cl = wrap(sc.caption, 26);
      const cs = Math.max(1, Math.min(4, Math.floor((W * 0.86) / (Math.max(...cl.map((l) => l.length), 1) * (GLYPH_W + 1)))));
      drawText(cl, H * 0.7, cs, mix(fg, accent, 0.35), easeOut((local - 0.2) / 0.4));
    }
    // presenter dot (breathing) + overall progress bar
    const r = Math.max(2, Math.round(W * 0.03 * (1 + 0.12 * Math.sin(t * 4))));
    rect(W * 0.08, H * 0.88 - r, r * 2, r * 2, accent, 0.9);
    rect(0, H - Math.max(2, Math.round(H * 0.006)), W * (t / total), Math.max(2, Math.round(H * 0.006)), accent);

    if (!ff.stdin.write(frame)) await new Promise((r2) => ff.stdin.once('drain', r2));
  }
  ff.stdin.end();
  await done;
  return { frames, duration: total };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    scenes: { type: 'string' }, out: { type: 'string' }, width: { type: 'string', default: '1080' }, height: { type: 'string', default: '1920' },
    fps: { type: 'string', default: '30' }, duration: { type: 'string' }, pixel: { type: 'string', default: '4' },
  } });
  if (!values.scenes || !values.out) { console.error('usage: render.ts --scenes scenes.json --out video.mp4 [--width 1080 --height 1920 --fps 30 --duration S --pixel 4]'); process.exit(2); }
  const sf = JSON.parse(fs.readFileSync(values.scenes, 'utf8')) as SceneFile;
  const r = await render(sf, values.out, Number(values.width), Number(values.height), Number(values.fps), values.duration ? Number(values.duration) : undefined, Number(values.pixel));
  console.log(JSON.stringify({ ok: true, out: values.out, ...r }));
}
