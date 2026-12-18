// Interactive channel onboarding, cloning and environment checks.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { channelDir, channelsDir, dataRoot, defaultChannel, deepMerge, isValidTimezone, listChannels, root, validateChannel } from './config.ts';
import type { Ctx } from './context.ts';
import { listVoices } from './elevenlabs.ts';
import { writeFileAtomic, writeJson } from './storage.ts';
import { DAYS, type ChannelConfig, type Day, type PublishMode } from './types.ts';
import { connect } from './youtube.ts';

export interface Answers {
  name?: string; id?: string; niches?: string; language?: string; timezone?: string; audience?: string;
  formats?: 'shorts' | 'longForm' | 'both'; animationSkill?: string;
  devDays?: string; devTime?: string; pubDays?: string; pubTimes?: string;
  publishingMode?: PublishMode; analysisTime?: string; learning?: boolean; autoApply?: boolean;
}

const parseDays = (s?: string): Day[] | undefined => {
  if (!s?.trim()) return undefined;
  const d = s.toLowerCase().split(/[\s,]+/).map((x) => x.slice(0, 3)).filter(Boolean);
  if (d.includes('dai') || d.includes('eve')) return [...DAYS];
  return d.filter((x): x is Day => (DAYS as string[]).includes(x));
};

/** Pure: answers -> channel config with safe defaults (nothing auto-enabled or public). */
export function buildChannelConfig(a: Answers): ChannelConfig {
  const name = a.name?.trim() || 'New Channel';
  const id = (a.id?.trim() || name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 49) || 'channel';
  const c = defaultChannel(id, name);
  if (a.language?.trim()) c.language = a.language.trim();
  if (a.timezone?.trim()) c.timezone = a.timezone.trim();
  if (a.audience?.trim()) c.audience = a.audience.trim();
  if (a.niches?.trim()) c.niches = a.niches.split(',').map((s) => s.trim()).filter(Boolean);
  if (a.animationSkill?.trim()) c.animationSkill = a.animationSkill.trim();
  if (a.formats) { c.formats.shorts.enabled = a.formats !== 'longForm'; c.formats.longForm.enabled = a.formats !== 'shorts'; }
  const fmt = c.formats.shorts.enabled ? 'shorts' : 'longForm';
  const dd = parseDays(a.devDays);
  if (dd?.length && a.devTime) c.schedule.development[fmt] = { days: dd, time: a.devTime, count: 1 };
  const pd = parseDays(a.pubDays);
  if (pd?.length && a.pubTimes) c.schedule.publishing[fmt] = { days: pd, times: a.pubTimes.split(/[\s,]+/).filter(Boolean) };
  if (a.analysisTime) c.schedule.analysis.time = a.analysisTime;
  if (a.publishingMode) {
    c.youtube.publishingMode = a.publishingMode;
    c.youtube.allowPublicPublishing = a.publishingMode === 'public' || a.publishingMode === 'scheduled';
  }
  if (a.learning !== undefined) c.learning.enabled = a.learning;
  if (a.autoApply !== undefined) c.learning.autoApplyMinorChanges = a.autoApply;
  // Schedules are written but stay disabled until the owner flips them on.
  c.schedule.development.enabled = false;
  c.schedule.publishing.enabled = false;
  c.schedule.analysis.enabled = false;
  c.enabled = false;
  return c;
}

function copyTemplateDocs(id: string, name: string, from = path.join(channelsDir(), '_template')): void {
  const dir = channelDir(id);
  fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
  for (const f of ['brand.md', 'content-strategy.md', 'learned-strategy.md']) {
    const src = path.join(from, f);
    const dst = path.join(dir, f);
    if (fs.existsSync(dst)) continue;
    const text = fs.existsSync(src) ? fs.readFileSync(src, 'utf8') : `# ${f}\n`;
    writeFileAtomic(dst, text.replaceAll('{{CHANNEL_NAME}}', name));
  }
}

export async function channelNew(ctx: Ctx): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = async (q: string, def = '') => (await rl.question(`${q}${def ? ` [${def}]` : ''} (Enter to ${def ? 'accept' : 'skip'}): `)).trim() || def;
  try {
    console.log('\nNew channel. Every step can be skipped and changed later in channels/<id>/channel.json.\n');
    const a: Answers = {};
    a.name = await ask('1. Channel name');
    a.id = await ask('2. Unique channel id (lowercase-dashes)', (a.name || 'channel').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''));
    if (listChannels().includes(a.id)) throw new Error(`channel "${a.id}" already exists`);
    a.niches = await ask('3. Niches (comma separated)');
    a.language = await ask('4. Language', 'English');
    let tz = await ask('   Timezone (IANA, e.g. Asia/Kolkata)', Intl.DateTimeFormat().resolvedOptions().timeZone);
    while (!isValidTimezone(tz)) tz = await ask(`   "${tz}" is not a valid timezone, try again`, 'UTC');
    a.timezone = tz;
    a.audience = await ask('5. Target audience');
    a.formats = (await ask('6. Formats: shorts / longForm / both', 'shorts')) as Answers['formats'];
    const skills = fs.readdirSync(path.join(root(), 'animation-skills')).filter((d) => fs.existsSync(path.join(root(), 'animation-skills', d, 'SKILL.md')));
    a.animationSkill = await ask(`7. Animation skill (${skills.join(', ')})`, 'example-animation');
    const brand = await ask('8. Path to an existing brand.md to import (or Enter to use the template)');
    const assets = await ask('   Path to a folder of brand assets to copy (or Enter)');
    a.devDays = await ask('11. Development schedule days (e.g. mon,wed,fri or daily)');
    if (a.devDays) a.devTime = await ask('    Development time HH:MM', '06:00');
    a.pubDays = await ask('12. Publishing days (e.g. mon,wed,fri)');
    if (a.pubDays) a.pubTimes = await ask('    Publishing times HH:MM (comma separated)', '08:00');
    a.publishingMode = (await ask('13. Publishing mode: private / unlisted / public / scheduled', 'private')) as PublishMode;
    if (a.publishingMode === 'public' || a.publishingMode === 'scheduled') {
      const ok = await ask(`    "${a.publishingMode}" makes videos PUBLIC automatically. Type "yes" to allow`, 'no');
      if (ok !== 'yes') { a.publishingMode = 'private'; console.log('    Keeping private.'); }
    }
    a.analysisTime = await ask('14. Daily analytics time HH:MM', '21:00');
    a.learning = (await ask('15. Learn from performance (y/n)', 'y')).startsWith('y');
    a.autoApply = (await ask('    Auto-apply well-supported MINOR findings to learned-strategy.md (y/n)', 'n')).startsWith('y');

    const cfg = buildChannelConfig(a);
    copyTemplateDocs(cfg.id, cfg.name);
    if (brand && fs.existsSync(brand)) fs.copyFileSync(brand, path.join(channelDir(cfg.id), 'brand.md'));
    if (assets && fs.existsSync(assets)) fs.cpSync(assets, path.join(channelDir(cfg.id), 'assets'), { recursive: true });

    if (process.env.ELEVENLABS_API_KEY && (await ask('9. Pick an ElevenLabs voice now? (y/n)', 'y')).startsWith('y')) {
      try {
        const voices = await listVoices(ctx);
        voices.slice(0, 60).forEach((v, i) => console.log(`   ${String(i + 1).padStart(2)}. ${v.name} (${v.category ?? '-'}) ${v.voice_id}`));
        const pick = Number(await ask('   Number'));
        if (voices[pick - 1]) { cfg.voice.voiceId = voices[pick - 1].voice_id; cfg.voice.voiceName = voices[pick - 1].name; }
      } catch (e) { console.log(`   could not list voices: ${(e as Error).message}`); }
    } else console.log('9. Voice: skipped (later: npm run voices:list, then set voice.voiceId)');

    writeJson(path.join(channelDir(cfg.id), 'channel.json'), cfg);
    if ((await ask('10. Connect the YouTube channel now? (y/n)', 'n')).startsWith('y')) {
      try {
        const r = await connect(ctx, cfg);
        cfg.youtube.channelId = r.channelId;
        writeJson(path.join(channelDir(cfg.id), 'channel.json'), cfg);
        console.log(`   connected: ${r.title} (${r.channelId})`);
      } catch (e) { console.log(`   YouTube not connected: ${(e as Error).message}`); }
    }
    const { errors, warnings } = validateChannel(cfg, { checkSkill: true });
    for (const w of warnings) console.log(`warning: ${w}`);
    for (const e of errors) console.log(`ERROR: ${e}`);
    return cfg.id;
  } finally { rl.close(); }
}

/** Clone config + brand docs + assets. Never copies credentials, analytics, jobs or the YouTube id. */
export function cloneChannel(srcId: string, dstId: string, dstName?: string): ChannelConfig {
  if (!/^[a-z0-9][a-z0-9-]{1,48}$/.test(dstId)) throw new Error(`invalid channel id "${dstId}"`);
  const src = channelDir(srcId);
  const dst = channelDir(dstId);
  if (!fs.existsSync(path.join(src, 'channel.json'))) throw new Error(`channel ${srcId} not found`);
  if (fs.existsSync(dst)) throw new Error(`channels/${dstId} already exists`);
  const skip = /(^|\/)(token\.json|client_secret[^/]*\.json|\.env.*|.*\.pem|private)$/i;
  fs.cpSync(src, dst, { recursive: true, filter: (p) => !skip.test(path.relative(src, p)) });
  const raw = JSON.parse(fs.readFileSync(path.join(src, 'channel.json'), 'utf8'));
  const cfg = deepMerge(defaultChannel(dstId), raw) as ChannelConfig;
  cfg.id = dstId;
  cfg.name = dstName ?? `${cfg.name} (copy)`;
  cfg.enabled = false;
  cfg.youtube = { ...cfg.youtube, channelId: '', publishingMode: 'private', allowPublicPublishing: false };
  cfg.voice = { ...cfg.voice };
  cfg.schedule.development.enabled = false;
  cfg.schedule.publishing.enabled = false;
  cfg.schedule.analysis.enabled = false;
  writeJson(path.join(dst, 'channel.json'), cfg);
  // learned strategy is derived from the source channel's analytics: start fresh.
  const tpl = path.join(channelsDir(), '_template', 'learned-strategy.md');
  writeFileAtomic(path.join(dst, 'learned-strategy.md'), (fs.existsSync(tpl) ? fs.readFileSync(tpl, 'utf8') : '# Learned strategy\n\n<!-- strategy-version: 1 -->\n').replaceAll('{{CHANNEL_NAME}}', cfg.name));
  return cfg;
}

export function checkSetup(): { ok: boolean; lines: string[] } {
  const lines: string[] = [];
  let ok = true;
  const check = (label: string, fn: () => string) => {
    try { lines.push(`ok   ${label}: ${fn()}`); } catch (e) { ok = false; lines.push(`MISS ${label}: ${(e as Error).message.split('\n')[0]}`); }
  };
  check('node >= 24', () => { if (Number(process.versions.node.split('.')[0]) < 24) throw new Error(process.version); return process.version; });
  check('ffmpeg', () => execFileSync('ffmpeg', ['-version']).toString().split('\n')[0]);
  check('ffprobe', () => execFileSync('ffprobe', ['-version']).toString().split('\n')[0]);
  check('claude CLI', () => execFileSync('claude', ['--version']).toString().trim());
  if (!fs.existsSync(path.join(root(), '.env'))) {
    fs.copyFileSync(path.join(root(), '.env.example'), path.join(root(), '.env'));
    lines.push('new  .env created from .env.example: fill in your keys');
  }
  lines.push(`${process.env.ELEVENLABS_API_KEY ? 'ok  ' : 'todo'} ELEVENLABS_API_KEY ${process.env.ELEVENLABS_API_KEY ? 'set' : 'not set (needed for real voiceovers)'}`);
  lines.push(`${process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET ? 'ok  ' : 'todo'} GOOGLE_CLIENT_ID/SECRET ${process.env.GOOGLE_CLIENT_ID ? 'set' : 'not set (needed for YouTube)'}`);
  fs.mkdirSync(dataRoot(), { recursive: true });
  for (const id of listChannels()) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(channelDir(id), 'channel.json'), 'utf8'));
      const { errors, warnings } = validateChannel(deepMerge(defaultChannel(id), raw) as ChannelConfig, { checkSkill: true, expectedId: id });
      lines.push(`${errors.length ? 'ERR ' : 'ok  '} channel ${id}${errors.length ? `: ${errors.join('; ')}` : ''}${warnings.length ? ` (${warnings.length} warning(s): npm run channel:validate -- ${id})` : ''}`);
      if (errors.length) ok = false;
    } catch (e) { ok = false; lines.push(`ERR  channel ${id}: ${(e as Error).message}`); }
  }
  return { ok, lines };
}
