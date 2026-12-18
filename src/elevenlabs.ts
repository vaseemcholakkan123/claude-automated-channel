// ElevenLabs: list voices, generate narration with character timestamps, cache results.
// The API key comes only from ELEVENLABS_API_KEY and is never logged or shown to Claude.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { channelData } from './config.ts';
import type { Ctx } from './context.ts';
import { ffmpeg, probe } from './media.ts';
import { HttpError, request, requestJson } from './net.ts';
import { addUsage, readUsage, writeJson } from './storage.ts';
import type { ChannelConfig, FactoryConfig, Word } from './types.ts';

const API = 'https://api.elevenlabs.io';

export interface Voice { voice_id: string; name: string; category?: string; labels?: Record<string, string>; description?: string }
export interface Alignment { characters: string[]; character_start_times_seconds: number[]; character_end_times_seconds: number[] }

export class BudgetError extends Error {}

function apiKey(): string {
  const k = process.env.ELEVENLABS_API_KEY;
  if (!k) throw new Error('ELEVENLABS_API_KEY is not set. Add it to .env (see README: ElevenLabs setup).');
  return k;
}

export async function listVoices(ctx: Ctx): Promise<Voice[]> {
  const voices: Voice[] = [];
  let token = '';
  for (let page = 0; page < 20; page++) {
    const url = `${API}/v2/voices?page_size=100${token ? `&next_page_token=${encodeURIComponent(token)}` : ''}`;
    const r = await requestJson<{ voices: Voice[]; has_more?: boolean; next_page_token?: string }>(ctx, url, { headers: { 'xi-api-key': apiKey() } }, { label: 'ElevenLabs voices' });
    voices.push(...r.voices);
    if (!r.has_more || !r.next_page_token) break;
    token = r.next_page_token;
  }
  return voices;
}

/** Character alignment -> words with start/end seconds. Punctuation stays attached to its word. */
export function charsToWords(a: Alignment): Word[] {
  const words: Word[] = [];
  let w = '', s = 0, e = 0;
  a.characters.forEach((ch, i) => {
    if (/\s/.test(ch)) {
      if (w) words.push({ w, s, e });
      w = '';
      return;
    }
    if (!w) s = a.character_start_times_seconds[i];
    w += ch;
    e = a.character_end_times_seconds[i];
  });
  if (w) words.push({ w, s, e });
  return words.map((x) => ({ w: x.w, s: round3(x.s), e: round3(x.e) }));
}
const round3 = (n: number) => Math.round(n * 1000) / 1000;

export function ttsCacheKey(text: string, v: ChannelConfig['voice']): string {
  return crypto.createHash('sha256').update(JSON.stringify({ text, voiceId: v.voiceId, modelId: v.modelId, settings: v.settings ?? null })).digest('hex').slice(0, 32);
}

export interface VoiceoverOut { mp3: string; timestamps: string; metadata: string; duration: number; mock: boolean; cached: boolean }

/**
 * Generate (or reuse) narration for `text` into jobDir: voiceover.mp3, audio-timestamps.json,
 * voiceover-metadata.json. A cache hit never calls the API again.
 */
export async function generateVoiceover(ctx: Ctx, ch: ChannelConfig, factory: FactoryConfig, text: string, jobDir: string): Promise<VoiceoverOut> {
  const out = {
    mp3: path.join(jobDir, 'voiceover.mp3'),
    timestamps: path.join(jobDir, 'audio-timestamps.json'),
    metadata: path.join(jobDir, 'voiceover-metadata.json'),
  };
  if (ctx.dryRun) return mockVoiceover(ctx, text, out);

  if (!ch.voice.voiceId) throw new Error(`channel ${ch.id} has no voice.voiceId (run: npm run voices:list, then set it in channels/${ch.id}/channel.json)`);
  const key = ttsCacheKey(text, ch.voice);
  const cacheDir = path.join(channelData(ch.id), 'cache', 'tts', key);
  const cachedMp3 = path.join(cacheDir, 'voiceover.mp3');
  const cachedAlign = path.join(cacheDir, 'alignment.json');
  let cached = fs.existsSync(cachedMp3) && fs.existsSync(cachedAlign);
  let requestId: string | null = null;

  if (!cached) {
    const limit = factory.limits.elevenlabsMaxCharactersPerMonth;
    const used = readUsage(ctx.now()).elevenlabsCharacters;
    if (limit > 0 && used + text.length > limit) {
      throw new BudgetError(`ElevenLabs monthly character budget would be exceeded (${used} used + ${text.length} > ${limit}). Raise limits.elevenlabsMaxCharactersPerMonth in factory.json to continue.`);
    }
    const body: Record<string, unknown> = { text, model_id: ch.voice.modelId || undefined };
    if (ch.voice.settings && Object.keys(ch.voice.settings).length) body.voice_settings = ch.voice.settings;
    const res = await request(ctx, `${API}/v1/text-to-speech/${encodeURIComponent(ch.voice.voiceId)}/with-timestamps?output_format=mp3_44100_128`, {
      method: 'POST',
      headers: { 'xi-api-key': apiKey(), 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
    }, { label: 'ElevenLabs TTS', retries: 2 });
    const raw = await res.text();
    if (!res.ok) throw new HttpError('ElevenLabs TTS', res.status, raw);
    requestId = res.headers.get('request-id');
    const j = JSON.parse(raw) as { audio_base64: string; alignment: Alignment | null; normalized_alignment?: Alignment | null };
    if (!j.alignment) throw new Error('ElevenLabs returned no alignment for this request');
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(cachedMp3, Buffer.from(j.audio_base64, 'base64'));
    writeJson(cachedAlign, { alignment: j.alignment, normalized_alignment: j.normalized_alignment ?? null, requestId });
    addUsage(ctx.now(), (u) => { u.elevenlabsCharacters += text.length; });
    cached = false;
  } else {
    ctx.log(`  voiceover: cache hit (${key.slice(0, 8)}), no ElevenLabs call`);
  }

  fs.copyFileSync(cachedMp3, out.mp3);
  const { alignment } = JSON.parse(fs.readFileSync(cachedAlign, 'utf8')) as { alignment: Alignment };
  const words = charsToWords(alignment);
  const duration = (await probe(out.mp3)).duration;
  writeJson(out.timestamps, { source: 'elevenlabs', unit: 'seconds', duration, words, alignment });
  writeJson(out.metadata, {
    provider: 'elevenlabs', voiceId: ch.voice.voiceId, voiceName: ch.voice.voiceName ?? null, modelId: ch.voice.modelId,
    settings: ch.voice.settings ?? null, characters: text.length, durationSeconds: duration,
    cacheKey: key, fromCache: cached, requestId, mock: false, generatedAt: ctx.now().toISOString(),
    costNote: 'ElevenLabs bills by characters; the exact credit cost depends on your plan and model.',
  });
  return { ...out, duration, mock: false, cached };
}

/** Dry-run narration: a quiet tone with synthetic word timings at ~2.6 words/s. Clearly labelled MOCK. */
async function mockVoiceover(ctx: Ctx, text: string, out: { mp3: string; timestamps: string; metadata: string }): Promise<VoiceoverOut> {
  const tokens = text.split(/\s+/).filter(Boolean);
  const words: Word[] = [];
  let t = 0.15;
  for (const w of tokens) {
    const len = 0.18 + 0.045 * w.replace(/[^\w]/g, '').length;
    words.push({ w, s: round3(t), e: round3(t + len) });
    t += len + (/[.!?]$/.test(w) ? 0.35 : /[,;:]$/.test(w) ? 0.15 : 0.05);
  }
  const duration = round3(t + 0.4);
  await ffmpeg(['-f', 'lavfi', '-i', `aevalsrc=0.2*sin(2*PI*196*t)*(0.55+0.45*sin(2*PI*2.6*t)):s=44100:d=${duration}`, '-c:a', 'libmp3lame', '-b:a', '96k', out.mp3]);
  writeJson(out.timestamps, { source: 'mock', unit: 'seconds', duration, words });
  writeJson(out.metadata, { provider: 'MOCK (dry-run: no ElevenLabs call)', characters: text.length, durationSeconds: duration, mock: true, generatedAt: ctx.now().toISOString() });
  return { ...out, duration, mock: true, cached: false };
}
