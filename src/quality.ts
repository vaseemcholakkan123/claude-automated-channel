// Technical quality checks (deterministic, ffmpeg/ffprobe based) + report writing.
import fs from 'node:fs';
import { detectBlack, detectFreeze, detectSilence, loudness, probe, type Loudness, type Probe, type Span } from './media.ts';
import type { ChannelConfig, FormatProfile, Word } from './types.ts';

export interface TechnicalResult {
  pass: boolean;
  errors: string[];
  warnings: string[];
  probe: Probe | null;
  loudness: Loudness | null;
  silence: Span[];
  black: Span[];
  freeze: Span[];
}

export async function technicalChecks(p: {
  file: string; profile: FormatProfile; format: 'shorts' | 'longForm'; ch: ChannelConfig;
  voiceDuration?: number; words?: Word[];
}): Promise<TechnicalResult> {
  const errors: string[] = [];
  const warnings: string[] = [];
  const r: TechnicalResult = { pass: false, errors, warnings, probe: null, loudness: null, silence: [], black: [], freeze: [] };
  if (!fs.existsSync(p.file) || fs.statSync(p.file).size === 0) { errors.push(`video file missing or empty: ${p.file}`); return r; }
  let pr: Probe;
  try { pr = await probe(p.file); } catch (e) { errors.push(`ffprobe cannot read the file (not playable): ${(e as Error).message.split('\n')[0]}`); return r; }
  r.probe = pr;
  if (!pr.hasVideo) errors.push('no video stream');
  if (!pr.hasAudio) errors.push('no audio track');
  if (pr.width !== p.profile.width || pr.height !== p.profile.height) errors.push(`resolution ${pr.width}x${pr.height}, expected ${p.profile.width}x${p.profile.height}`);
  if (Math.abs(pr.fps - p.profile.fps) > 0.02) errors.push(`frame rate ${pr.fps}, expected ${p.profile.fps}`);
  const [minS, maxS] = p.profile.targetSeconds;
  if (p.format === 'shorts' && pr.duration > 180) errors.push(`duration ${pr.duration.toFixed(1)} s exceeds the 180 s Shorts limit`);
  if (pr.duration < minS || pr.duration > maxS) warnings.push(`duration ${pr.duration.toFixed(1)} s is outside the target ${minS}-${maxS} s`);
  if (p.voiceDuration) {
    if (pr.duration < p.voiceDuration - 0.25) errors.push(`video (${pr.duration.toFixed(2)} s) is shorter than the narration (${p.voiceDuration.toFixed(2)} s): narration would be cut`);
    if (pr.duration > p.voiceDuration + 4) warnings.push(`video runs ${(pr.duration - p.voiceDuration).toFixed(1)} s past the end of the narration`);
  }
  if (pr.hasAudio) {
    r.loudness = await loudness(p.file);
    if (!r.loudness) warnings.push('could not measure loudness');
    else {
      const { integratedLufs: I, truePeakDb: tp } = r.loudness;
      if (!Number.isFinite(I) || Math.abs(I - p.ch.audio.targetLufs) > 1.5) errors.push(`integrated loudness ${I} LUFS, target ${p.ch.audio.targetLufs} ±1.5`);
      if (Number.isFinite(tp) && tp > p.ch.audio.truePeakDb + 0.5) errors.push(`true peak ${tp} dBTP above ${p.ch.audio.truePeakDb} dBTP`);
    }
    r.silence = await detectSilence(p.file, p.ch.quality.maxSilenceSeconds, pr.duration);
    for (const s of r.silence) errors.push(`silence ${s.duration.toFixed(1)} s at ${s.start.toFixed(1)}-${s.end.toFixed(1)} s`);
  }
  if (pr.hasVideo) {
    r.black = await detectBlack(p.file, p.ch.quality.maxBlackSeconds);
    for (const s of r.black) errors.push(`black/blank picture ${s.duration.toFixed(1)} s at ${s.start.toFixed(1)} s`);
    r.freeze = await detectFreeze(p.file, p.ch.quality.maxFreezeSeconds, pr.duration);
    for (const s of r.freeze) warnings.push(`frozen picture ${s.duration.toFixed(1)} s at ${s.start.toFixed(1)} s (fine if intentional)`);
  }
  if (p.words?.length) {
    for (let i = 1; i < p.words.length; i++) {
      if (p.words[i].s < p.words[i - 1].s - 0.01) { errors.push(`word timings are not in order near "${p.words[i].w}" (${p.words[i].s} s)`); break; }
    }
    const last = p.words[p.words.length - 1].e;
    if (last > pr.duration + 0.5) errors.push(`captions end at ${last.toFixed(2)} s, after the video ends (${pr.duration.toFixed(2)} s)`);
  }
  r.pass = errors.length === 0;
  return r;
}

export interface CreativeReview {
  pass: boolean;
  mock?: boolean;
  summary?: string;
  checks?: Record<string, { ok: boolean; note?: string }>;
  issues?: { severity: 'blocker' | 'major' | 'minor'; description: string; fix?: string; time?: string }[];
  framesReviewed?: string[];
}

export function qualityReport(p: { jobId: string; attempt: number; tech: TechnicalResult; creative: CreativeReview | null; frames: string[]; sheet: string; mock: boolean }): string {
  const t = p.tech;
  const lines = [
    `# Quality report: ${p.jobId}`,
    '',
    `Attempt ${p.attempt}. Generated ${new Date().toISOString()}.${p.mock ? ' **MOCK RUN (dry-run): providers were mocked.**' : ''}`,
    '',
    `## Technical checks: ${t.pass ? 'PASS' : 'FAIL'}`,
    '',
    t.probe ? `- ${t.probe.width}x${t.probe.height} @ ${t.probe.fps} fps, ${t.probe.duration.toFixed(2)} s, video ${t.probe.videoCodec ?? '-'}, audio ${t.probe.audioCodec ?? 'none'}` : '- file could not be probed',
    t.loudness ? `- loudness ${t.loudness.integratedLufs} LUFS integrated, true peak ${t.loudness.truePeakDb} dBTP` : '- loudness: not measured',
    ...t.errors.map((e) => `- ERROR: ${e}`),
    ...t.warnings.map((w) => `- warning: ${w}`),
    '',
    `## Creative review: ${p.creative === null ? 'NOT RUN' : p.creative.mock ? 'MOCK (no visual review was performed)' : p.creative.pass ? 'PASS' : 'FAIL'}`,
    '',
  ];
  if (p.creative && !p.creative.mock) {
    if (p.creative.summary) lines.push(p.creative.summary, '');
    for (const [k, v] of Object.entries(p.creative.checks ?? {})) lines.push(`- ${v.ok ? 'ok' : 'PROBLEM'} ${k}${v.note ? `: ${v.note}` : ''}`);
    for (const i of p.creative.issues ?? []) lines.push(`- [${i.severity}]${i.time ? ` ${i.time}` : ''} ${i.description}${i.fix ? ` -> fix: ${i.fix}` : ''}`);
    lines.push('', `Frames reported as inspected by Claude: ${(p.creative.framesReviewed ?? []).length} of ${p.frames.length} supplied.`);
  }
  lines.push('', '## Preview images supplied', '', `- contact sheet: ${p.sheet}`, ...p.frames.map((f) => `- ${f}`), '');
  return lines.join('\n');
}
