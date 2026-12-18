// Paths, .env loading, factory + channel configuration with validation.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DAYS, FORMATS, PUBLISH_MODES,
  type ChannelConfig, type FactoryConfig, type Day,
} from './types.ts';

export const REPO_ROOT = path.resolve(import.meta.dirname, '..');

/** Framework root (channels/, animation-skills/, .claude/). Tests point this at a temp dir. */
export function root(): string { return process.env.YF_ROOT ?? REPO_ROOT; }
export function dataRoot(): string {
  const d = process.env.YF_DATA_DIR;
  return d ? path.resolve(root(), expandHome(d)) : path.join(root(), 'data');
}
export function channelsDir(): string { return path.join(root(), 'channels'); }
export function channelDir(id: string): string { return path.join(channelsDir(), id); }
export function channelData(id: string): string { return path.join(dataRoot(), id); }
export function jobsDir(id: string): string { return path.join(channelData(id), 'videos'); }
export function jobDir(channelId: string, jobId: string): string { return path.join(jobsDir(channelId), jobId); }
export function animationSkillDir(name: string): string { return path.join(root(), 'animation-skills', name); }
/** Per-channel credentials live OUTSIDE the repository. */
export function secretsDir(channelId: string): string {
  const base = process.env.YF_SECRETS_DIR ? expandHome(process.env.YF_SECRETS_DIR) : path.join(os.homedir(), '.config', 'youtube-factory');
  return path.join(base, channelId);
}
export function expandHome(p: string): string { return p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p; }

/** Minimal .env loader. Never overrides variables already set in the environment. */
export function loadEnv(file = path.join(root(), '.env')): void {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!m || line.trimStart().startsWith('#')) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (process.env[m[1]] === undefined && v !== '') process.env[m[1]] = v;
  }
}

// ---------------------------------------------------------------- factory.json

export const DEFAULT_FACTORY: FactoryConfig = {
  claude: {
    auth: 'subscription',
    model: '',
    maxTurns: { research: 40, script: 40, animation: 150, review: 25, analysis: 30 },
    timeoutMinutes: { default: 45, animation: 180 },
    maxUsdPerDay: 0,
  },
  limits: { maxVideosPerDay: 2, maxConcurrentJobs: 1, maxRetries: 2, elevenlabsMaxCharactersPerMonth: 0 },
  scheduler: {
    developmentGraceHours: 6, publishGraceMinutes: 90, scheduledLookaheadHours: 72,
    minPublishLeadMinutes: 15, analysisGraceHours: 12,
  },
};

export function loadFactory(): FactoryConfig {
  const f = path.join(root(), 'factory.json');
  const raw = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : {};
  const cfg = deepMerge(structuredClone(DEFAULT_FACTORY), raw) as FactoryConfig;
  if (!['subscription', 'api-key'].includes(cfg.claude.auth)) throw new ConfigError('factory.json', ['claude.auth must be "subscription" or "api-key"']);
  return cfg;
}

// ---------------------------------------------------------------- channel.json

/** Safe defaults: disabled, nothing scheduled, private uploads, approvals on. */
export function defaultChannel(id: string, name = id): ChannelConfig {
  return {
    id, name,
    enabled: false,
    language: 'English',
    timezone: 'UTC',
    niches: [],
    audience: '',
    animationSkill: 'example-animation',
    voice: { provider: 'elevenlabs', voiceId: '', modelId: 'eleven_multilingual_v2' },
    youtube: {
      channelId: '', publishingMode: 'private', allowPublicPublishing: false,
      categoryId: '27', madeForKids: false, containsSyntheticMedia: false, defaultTags: [], uploadCaptions: true,
    },
    formats: {
      shorts: { enabled: true, width: 1080, height: 1920, fps: 30, targetSeconds: [30, 70] },
      longForm: { enabled: false, width: 1920, height: 1080, fps: 30, targetSeconds: [240, 900] },
    },
    audio: { targetLufs: -14, truePeakDb: -1 },
    captions: { srt: true, burnIn: false },
    quality: { maxSilenceSeconds: 2.5, maxBlackSeconds: 1.5, maxFreezeSeconds: 8 },
    schedule: {
      development: { enabled: false },
      publishing: { enabled: false },
      analysis: { enabled: false, days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'], time: '21:00' },
    },
    approval: { script: true, video: true },
    learning: { enabled: true, autoApplyMinorChanges: false },
    analytics: { includeRevenue: false },
  };
}

export class ConfigError extends Error {
  errors: string[];
  constructor(where: string, errors: string[]) {
    super(`${where} is invalid:\n  - ${errors.join('\n  - ')}`);
    this.errors = errors;
  }
}

export function listChannels(): string[] {
  if (!fs.existsSync(channelsDir())) return [];
  return fs.readdirSync(channelsDir())
    .filter((d) => !d.startsWith('_') && !d.startsWith('.') && fs.existsSync(path.join(channelsDir(), d, 'channel.json')))
    .sort();
}

export function readChannelRaw(id: string): unknown {
  const f = path.join(channelDir(id), 'channel.json');
  if (!fs.existsSync(f)) throw new ConfigError(`channel "${id}"`, [`${f} not found. Create it with: npm run channel:new`]);
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) {
    throw new ConfigError(f, [`not valid JSON: ${(e as Error).message}`]);
  }
}

export function loadChannel(id: string, opts: { checkSkill?: boolean } = {}): ChannelConfig {
  const raw = readChannelRaw(id) as Record<string, unknown>;
  const cfg = deepMerge(defaultChannel(id), raw) as ChannelConfig;
  const { errors } = validateChannel(cfg, { checkSkill: opts.checkSkill ?? false, expectedId: id });
  if (errors.length) throw new ConfigError(`channels/${id}/channel.json`, errors);
  return cfg;
}

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export function isValidTimezone(tz: string): boolean {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

export function validateChannel(c: ChannelConfig, opts: { checkSkill?: boolean; expectedId?: string } = {}): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  const req = (cond: unknown, msg: string) => { if (!cond) errors.push(msg); };

  req(typeof c.id === 'string' && /^[a-z0-9][a-z0-9-]{1,48}$/.test(c.id), `id: "${c.id}" must be 2-49 chars of lowercase letters, digits and dashes`);
  if (opts.expectedId && c.id !== opts.expectedId) errors.push(`id: "${c.id}" does not match its folder name "${opts.expectedId}"`);
  req(typeof c.name === 'string' && c.name.trim() !== '', 'name: required');
  req(typeof c.enabled === 'boolean', 'enabled: must be true or false');
  req(typeof c.timezone === 'string' && isValidTimezone(c.timezone), `timezone: "${c.timezone}" is not an IANA timezone (e.g. "Asia/Kolkata", "Europe/London")`);
  req(Array.isArray(c.niches) && c.niches.every((n) => typeof n === 'string'), 'niches: must be a list of strings');
  req(typeof c.animationSkill === 'string' && c.animationSkill !== '', 'animationSkill: required (a folder name in animation-skills/)');
  if (opts.checkSkill && c.animationSkill && !fs.existsSync(path.join(animationSkillDir(c.animationSkill), 'SKILL.md'))) {
    errors.push(`animationSkill: animation-skills/${c.animationSkill}/SKILL.md not found`);
  }

  req(c.voice?.provider === 'elevenlabs', 'voice.provider: only "elevenlabs" is supported');
  if (!c.voice?.voiceId) warnings.push('voice.voiceId is empty: run `npm run voices:list` and set it before generating audio');

  const yt = c.youtube;
  req(PUBLISH_MODES.includes(yt?.publishingMode), `youtube.publishingMode: must be one of ${PUBLISH_MODES.join(', ')}`);
  req(typeof yt?.allowPublicPublishing === 'boolean', 'youtube.allowPublicPublishing: must be true or false');
  if (yt && (yt.publishingMode === 'public' || yt.publishingMode === 'scheduled') && !yt.allowPublicPublishing) {
    errors.push(`youtube.publishingMode "${yt.publishingMode}" makes videos public; set youtube.allowPublicPublishing to true to confirm, or use "private"/"unlisted"`);
  }
  req(typeof yt?.categoryId === 'string' && /^\d+$/.test(yt.categoryId), 'youtube.categoryId: numeric string, e.g. "27" (Education)');
  if (yt && yt.channelId && !/^UC[\w-]{22}$/.test(yt.channelId)) errors.push(`youtube.channelId: "${yt.channelId}" does not look like a channel ID (UC + 22 chars)`);
  if (yt && !yt.channelId) warnings.push('youtube.channelId is empty: run `npm run youtube:connect -- <channel>` before publishing');

  let anyFormat = false;
  for (const f of FORMATS) {
    const p = c.formats?.[f];
    if (!p) { errors.push(`formats.${f}: missing`); continue; }
    anyFormat ||= p.enabled;
    req(Number.isInteger(p.width) && p.width >= 144 && p.width % 2 === 0, `formats.${f}.width: even integer >= 144`);
    req(Number.isInteger(p.height) && p.height >= 144 && p.height % 2 === 0, `formats.${f}.height: even integer >= 144`);
    req([24, 25, 30, 50, 60].includes(p.fps), `formats.${f}.fps: one of 24, 25, 30, 50, 60`);
    req(Array.isArray(p.targetSeconds) && p.targetSeconds.length === 2 && p.targetSeconds[0] > 0 && p.targetSeconds[1] >= p.targetSeconds[0], `formats.${f}.targetSeconds: [min, max] seconds`);
  }
  req(anyFormat, 'formats: enable at least one of shorts / longForm');
  if (c.formats?.shorts?.enabled && c.formats.shorts.targetSeconds?.[1] > 180) errors.push('formats.shorts.targetSeconds: Shorts cannot exceed 180 s');

  req(typeof c.audio?.targetLufs === 'number' && c.audio.targetLufs < 0, 'audio.targetLufs: negative number, e.g. -14');
  req(typeof c.audio?.truePeakDb === 'number' && c.audio.truePeakDb <= 0, 'audio.truePeakDb: <= 0, e.g. -1');

  const s = c.schedule;
  const checkDays = (days: unknown, where: string) => {
    if (!Array.isArray(days) || days.length === 0 || !days.every((d) => DAYS.includes(d as Day))) errors.push(`${where}.days: non-empty list of ${DAYS.join(', ')}`);
  };
  const checkTime = (t: unknown, where: string) => { if (typeof t !== 'string' || !TIME_RE.test(t)) errors.push(`${where}: "${String(t)}" must be HH:MM (24 h, channel timezone)`); };
  for (const f of FORMATS) {
    const d = s?.development?.[f];
    if (d) {
      checkDays(d.days, `schedule.development.${f}`);
      checkTime(d.time, `schedule.development.${f}.time`);
      req(Number.isInteger(d.count) && d.count >= 1 && d.count <= 10, `schedule.development.${f}.count: integer 1-10`);
      if (s.development.enabled && !c.formats[f]?.enabled) warnings.push(`schedule.development.${f} is set but formats.${f} is disabled`);
    }
    const p = s?.publishing?.[f];
    if (p) {
      checkDays(p.days, `schedule.publishing.${f}`);
      if (!Array.isArray(p.times) || p.times.length === 0) errors.push(`schedule.publishing.${f}.times: non-empty list of HH:MM`);
      else p.times.forEach((t, i) => checkTime(t, `schedule.publishing.${f}.times[${i}]`));
    }
  }
  if (s?.analysis) { checkDays(s.analysis.days, 'schedule.analysis'); checkTime(s.analysis.time, 'schedule.analysis.time'); }
  if (s?.publishing?.enabled && !yt?.channelId) errors.push('schedule.publishing.enabled is true but youtube.channelId is empty (connect the channel first)');

  req(typeof c.approval?.script === 'boolean' && typeof c.approval?.video === 'boolean', 'approval.script / approval.video: true or false');
  if (c.approval && !c.approval.video && s?.publishing?.enabled && yt?.publishingMode !== 'private') {
    warnings.push('approval.video is false and publishing is enabled: videos will go out without a human watching them');
  }
  req(typeof c.learning?.enabled === 'boolean' && typeof c.learning?.autoApplyMinorChanges === 'boolean', 'learning.enabled / learning.autoApplyMinorChanges: true or false');
  return { errors, warnings };
}

// ---------------------------------------------------------------- helpers

export function deepMerge(base: unknown, over: unknown): unknown {
  if (over === undefined) return base;
  if (Array.isArray(over) || over === null || typeof over !== 'object') return over;
  if (base === null || typeof base !== 'object' || Array.isArray(base)) return over;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(over as Record<string, unknown>)) out[k] = deepMerge(out[k], v);
  return out;
}
