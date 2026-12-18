// Command-line entry point. Run through npm scripts, e.g. `npm run create -- professor-zog --format shorts`.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { ConfigError, channelData, jobDir, listChannels, loadChannel, loadEnv, loadFactory, readChannelRaw, root, validateChannel, defaultChannel, deepMerge, channelDir } from './config.ts';
import { makeCtx, type Ctx } from './context.ts';
import { listVoices } from './elevenlabs.ts';
import { probe } from './media.ts';
import { analyzeChannel, createAndAdvance, improveStrategy, researchIdeas } from './ops.ts';
import { advance, approve, prepareResume, revise, type Env } from './pipeline.ts';
import { tick } from './scheduler.ts';
import { channelNew, checkSetup, cloneChannel } from './setup.ts';
import { findJob, listJobs, writeJson } from './storage.ts';
import { approvePending } from './strategy.ts';
import type { ChannelConfig, FormatId, Job, PublishMode } from './types.ts';
import { connect, publishJob, tokenFile } from './youtube.ts';

const HELP = `YouTube Factory

  npm run setup                                     check prerequisites, create .env
  npm run channel:new                               interactive channel onboarding (every step skippable)
  npm run channel:list
  npm run channel:clone -- <src> <dst> [--name "New Name"]   (no credentials/analytics/videos copied)
  npm run channel:validate -- <channel>
  npm run youtube:connect -- <channel>              OAuth; verifies the channel identity
  npm run voices:list                               ElevenLabs voices on your account
  npm run research -- <channel> [--count 8] [--format shorts|longForm]
  npm run create -- <channel> [--format shorts|longForm] [--topic "..."]
  npm run status -- [<channel>] [--job JOB_ID]
  npm run approve -- <JOB_ID> --stage script|video [--note "..."]
  npm run revise -- <JOB_ID> --stage script|video --notes "what to change"
  npm run resume -- <JOB_ID>                        continue after a pause/failure
  npm run publish -- <JOB_ID> [--mode private|unlisted|public|scheduled] [--at "YYYY-MM-DD HH:MM"] [--confirm-public]
  npm run analyze -- <channel>                      daily analytics + report
  npm run improve -- <channel>                      strategy proposals (validated in code)
  npm run strategy:approve -- <channel> <CHANGE_ID>
  npm run report -- <channel>                       print the latest report
  npm run tick [-- --channel <id>]                  scheduler entry point (cron)
  npm run demo                                      offline end-to-end demo (mocked providers)

Global flags: --dry-run (no paid/publishing calls; providers mocked and labelled MOCK), --yes`;

function env(ctx: Ctx, channelId: string): Env {
  return { ctx, ch: loadChannel(channelId, { checkSkill: true }), factory: loadFactory() };
}
const need = (v: string | undefined, what: string): string => { if (!v) throw new Error(`missing ${what}\n\n${HELP}`); return v; };
const asFormat = (f: string | undefined, ch: ChannelConfig): FormatId => {
  if (!f) return ch.formats.shorts.enabled ? 'shorts' : 'longForm';
  const m = f.toLowerCase().replace(/[-_ ]/g, '');
  if (m === 'shorts' || m === 'short') return 'shorts';
  if (m === 'longform' || m === 'long') return 'longForm';
  throw new Error(`unknown format "${f}" (shorts or longForm)`);
};

function jobLine(j: Job): string {
  const extra = j.blocked ? ` paused until ${j.blocked.until}` : j.error ? ` error(${j.error.step}): ${j.error.message.split('\n')[0].slice(0, 100)}` : '';
  return `${j.id.padEnd(44)} ${j.format.padEnd(8)} ${j.status.padEnd(26)}${j.mock ? ' MOCK' : ''}${j.youtube?.videoId ? ` https://youtu.be/${j.youtube.videoId}` : ''}${extra}`;
}

function nextHint(j: Job): string {
  switch (j.status) {
    case 'awaiting_script_approval': return `Review ${path.relative(root(), jobDir(j.channelId, j.id))}/script.txt (+ storyboard.json, research.md), then:\n  npm run approve -- ${j.id} --stage script\n  npm run revise -- ${j.id} --stage script --notes "..."`;
    case 'awaiting_video_approval': return `Watch ${path.relative(root(), jobDir(j.channelId, j.id))}/final.mp4 (see quality-report.md, previews/contact-sheet.jpg), then:\n  npm run approve -- ${j.id} --stage video\n  npm run revise -- ${j.id} --stage video --notes "..."`;
    case 'ready': return `Ready. Publish: npm run publish -- ${j.id} [--mode private|unlisted|scheduled --at "YYYY-MM-DD HH:MM"]`;
    case 'failed': return `Failed at ${j.error?.step}: ${j.error?.message.split('\n')[0]}\n  Fix the cause, then: npm run resume -- ${j.id}`;
    default: return j.blocked ? `Paused until ${j.blocked.until}: ${j.blocked.reason}\n  npm run resume -- ${j.id}` : '';
  }
}

async function main(argv: string[]): Promise<number> {
  loadEnv();
  const [cmd, ...rest] = argv;
  const { values: o, positionals: pos } = parseArgs({
    args: rest, allowPositionals: true, strict: true,
    options: {
      'dry-run': { type: 'boolean', default: false }, yes: { type: 'boolean', default: false },
      format: { type: 'string' }, topic: { type: 'string' }, stage: { type: 'string' }, note: { type: 'string' }, notes: { type: 'string' },
      mode: { type: 'string' }, at: { type: 'string' }, 'confirm-public': { type: 'boolean', default: false },
      count: { type: 'string' }, channel: { type: 'string' }, job: { type: 'string' }, name: { type: 'string' }, help: { type: 'boolean', default: false },
    },
  });
  const ctx = makeCtx({ dryRun: o['dry-run'], yes: o.yes });
  if (ctx.dryRun) ctx.log('DRY RUN: no paid or publishing calls; Claude, ElevenLabs and YouTube are mocked and labelled MOCK.');

  switch (cmd) {
    case undefined: case 'help': case '--help': console.log(HELP); return 0;

    case 'setup': {
      const r = checkSetup();
      console.log(r.lines.join('\n'));
      console.log(r.ok ? '\nReady. Next: npm run demo   (offline), then npm run channel:new' : '\nFix the MISS/ERR lines above.');
      return r.ok ? 0 : 1;
    }

    case 'channel:new': { const id = await channelNew(ctx); console.log(`\ncreated channels/${id}/  (disabled until you set "enabled": true)\nNext: npm run channel:validate -- ${id}`); return 0; }

    case 'channel:list': {
      for (const id of listChannels()) {
        try {
          const c = loadChannel(id);
          const fm = (['shorts', 'longForm'] as FormatId[]).filter((f) => c.formats[f].enabled).join('+');
          console.log(`${id.padEnd(22)} ${c.enabled ? 'ENABLED ' : 'disabled'} ${fm.padEnd(16)} skill=${c.animationSkill.padEnd(20)} youtube=${c.youtube.channelId ? (fs.existsSync(tokenFile(id)) ? 'connected' : 'id set, no token') : 'not connected'} mode=${c.youtube.publishingMode} dev=${c.schedule.development.enabled ? 'on' : 'off'} pub=${c.schedule.publishing.enabled ? 'on' : 'off'} analytics=${c.schedule.analysis.enabled ? 'on' : 'off'}`);
        } catch (e) { console.log(`${id.padEnd(22)} INVALID: ${(e as Error).message.split('\n')[1] ?? ''}`); }
      }
      return 0;
    }

    case 'channel:clone': {
      const c = cloneChannel(need(pos[0], 'source channel'), need(pos[1], 'new channel id'), o.name);
      console.log(`cloned to channels/${c.id}/ (disabled, private, no YouTube id, no credentials, fresh learned-strategy.md). Edit channel.json and brand.md, then connect YouTube.`);
      return 0;
    }

    case 'channel:validate': {
      const id = need(pos[0], 'channel id');
      const raw = readChannelRaw(id);
      const { errors, warnings } = validateChannel(deepMerge(defaultChannel(id), raw) as ChannelConfig, { checkSkill: true, expectedId: id });
      for (const w of warnings) console.log(`warning: ${w}`);
      for (const e of errors) console.log(`ERROR:   ${e}`);
      for (const f of ['brand.md', 'content-strategy.md', 'learned-strategy.md']) if (!fs.existsSync(path.join(channelDir(id), f))) console.log(`warning: channels/${id}/${f} is missing`);
      console.log(errors.length ? `\n${id}: INVALID` : `\n${id}: valid`);
      return errors.length ? 1 : 0;
    }

    case 'youtube:connect': {
      const id = need(pos[0], 'channel id');
      const ch = loadChannel(id);
      const r = await connect(ctx, ch);
      if (!ch.youtube.channelId) {
        const raw = readChannelRaw(id) as Record<string, Record<string, unknown>>;
        raw.youtube = { ...(raw.youtube ?? {}), channelId: r.channelId };
        writeJson(path.join(channelDir(id), 'channel.json'), raw);
      }
      console.log(`connected ${id} -> "${r.title}" (${r.channelId}). Token stored outside the repo at ${tokenFile(id)}`);
      return 0;
    }

    case 'voices:list': {
      if (ctx.dryRun) { console.log('dry-run: voices are not listed (no API call)'); return 0; }
      const voices = await listVoices(ctx);
      for (const v of voices) console.log(`${v.voice_id}  ${v.name}  (${v.category ?? '-'}${v.labels ? `; ${Object.values(v.labels).join(', ')}` : ''})`);
      console.log(`\n${voices.length} voices. Put the id in channels/<channel>/channel.json -> voice.voiceId`);
      return 0;
    }

    case 'research': {
      const e = env(ctx, need(pos[0], 'channel id'));
      const r = await researchIdeas(e, { count: o.count ? Number(o.count) : undefined, format: o.format ? asFormat(o.format, e.ch) : undefined });
      console.log(`${r.added.length} new idea(s) -> ${path.relative(root(), r.file)}`);
      for (const i of r.added) console.log(`  [${i.score ?? '-'}] ${i.format.padEnd(8)} ${i.title}`);
      return 0;
    }

    case 'create': {
      const e = env(ctx, need(pos[0], 'channel id'));
      const { job, result } = await createAndAdvance(e, { format: asFormat(o.format, e.ch), topic: o.topic });
      console.log(`\n${jobLine(job)}\n${nextHint(job)}`);
      return result === 'failed' ? 1 : 0;
    }

    case 'status': {
      if (o.job) { const j = findJob(o.job); console.log(JSON.stringify(j, null, 2)); console.log(`\n${nextHint(j)}`); return 0; }
      for (const id of pos[0] ? [pos[0]] : listChannels()) {
        const jobs = listJobs(id);
        console.log(`\n# ${id} (${jobs.length} job(s))`);
        for (const j of jobs) console.log(jobLine(j));
        const waiting = jobs.filter((j) => j.status.startsWith('awaiting_') || j.status === 'failed' || j.blocked);
        for (const j of waiting) console.log(`\n${j.id}:\n  ${nextHint(j)}`);
      }
      return 0;
    }

    case 'approve': case 'revise': {
      const job = findJob(need(pos[0], 'job id'));
      const stage = need(o.stage, '--stage script|video');
      if (stage !== 'script' && stage !== 'video') throw new Error('--stage must be script or video');
      const e = env(ctx, job.channelId);
      if (cmd === 'approve') approve(ctx, job, stage, o.note);
      else revise(ctx, job, stage, need(o.notes, '--notes "what to change"'));
      console.log(`${cmd === 'approve' ? 'approved' : 'revision queued'}: ${job.id} -> ${job.status}`);
      if (job.status !== 'ready') { await advance({ ...e, ctx: makeCtx({ dryRun: job.mock, yes: ctx.yes }) }, job); }
      console.log(`\n${jobLine(job)}\n${nextHint(job)}`);
      return 0;
    }

    case 'resume': {
      const job = findJob(need(pos[0], 'job id'));
      const e = env(makeCtx({ dryRun: job.mock }), job.channelId);
      prepareResume(e.ctx, job);
      const r = await advance(e, job);
      console.log(`\n${jobLine(job)} [${r}]\n${nextHint(job)}`);
      return r === 'failed' ? 1 : 0;
    }

    case 'publish': {
      const job = findJob(need(pos[0], 'job id'));
      const e = env(ctx, job.channelId);
      if (o.mode && !['private', 'unlisted', 'public', 'scheduled'].includes(o.mode)) throw new Error('--mode must be private, unlisted, public or scheduled');
      const msg = await publishJob(ctx, e.ch, e.factory, job, { mode: o.mode as PublishMode | undefined, at: o.at, confirmPublic: o['confirm-public'] });
      console.log(msg);
      return 0;
    }

    case 'analyze': {
      const r = await analyzeChannel(env(ctx, need(pos[0], 'channel id')));
      console.log(`report: ${path.relative(root(), r.reportFile)}${r.insightsFile ? `\ninsights: ${path.relative(root(), r.insightsFile)}` : ''}`);
      return 0;
    }

    case 'improve': {
      const r = await improveStrategy(env(ctx, need(pos[0], 'channel id')));
      for (const c of r.applied) console.log(`applied   ${c.id}: ${c.text}`);
      for (const c of r.pending) console.log(`PENDING   ${c.id}: ${c.text}\n          (${c.reason}) -> npm run strategy:approve -- ${pos[0]} ${c.id}`);
      for (const c of r.rejected) console.log(`rejected  ${c.id}: ${c.reason}`);
      if (!r.applied.length && !r.pending.length && !r.rejected.length) console.log('no changes proposed');
      return 0;
    }

    case 'strategy:approve': {
      const e = env(ctx, need(pos[0], 'channel id'));
      const c = approvePending(ctx, e.ch, need(pos[1], 'change id'));
      console.log(`applied ${c.id} to channels/${e.ch.id}/learned-strategy.md`);
      return 0;
    }

    case 'report': {
      const id = need(pos[0], 'channel id');
      const dir = path.join(channelData(id), 'reports');
      const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.md')).sort() : [];
      if (!files.length) { console.log(`no reports yet for ${id} (run: npm run analyze -- ${id})`); return 0; }
      const latest = files.filter((f) => !f.includes('-insights')).pop()!;
      console.log(fs.readFileSync(path.join(dir, latest), 'utf8'));
      const ins = latest.replace(/\.md$/, '-insights.md');
      if (files.includes(ins)) console.log(fs.readFileSync(path.join(dir, ins), 'utf8'));
      return 0;
    }

    case 'tick': { await tick(ctx, { channel: o.channel ?? pos[0] }); return 0; }

    case 'demo': return demo();

    default: console.error(`unknown command "${cmd}"\n\n${HELP}`); return 2;
  }
}

/** Offline end-to-end run on the bundled demo channel. Everything external is mocked and labelled. */
async function demo(): Promise<number> {
  const ctx = makeCtx({ dryRun: true });
  console.log('DEMO (offline): Claude, ElevenLabs and YouTube are MOCKED. The animation renderer, ffmpeg mux and QC are real.\n');
  const e = env(ctx, 'demo');
  const { job } = await createAndAdvance(e, { format: 'shorts', topic: 'Multiply by 11 trick (demo)' });
  for (const stage of ['script', 'video'] as const) {
    if (job.status === `awaiting_${stage}_approval`) {
      console.log(`[demo] auto-approving the ${stage} (in real use YOU approve with: npm run approve -- ${job.id} --stage ${stage})`);
      approve(ctx, job, stage, 'demo auto-approval (dry-run)');
      await advance(e, job);
    }
  }
  const dir = jobDir('demo', job.id);
  console.log(`\n${jobLine(job)}`);
  if (job.status !== 'ready') { console.log(nextHint(job)); return 1; }
  const p = await probe(path.join(dir, 'final.mp4'));
  await publishJob(ctx, e.ch, e.factory, job, { mode: 'private' });
  const a = await analyzeChannel(e);
  console.log(`\nfinal video : ${path.relative(root(), path.join(dir, 'final.mp4'))} (${p.width}x${p.height}, ${p.fps} fps, ${p.duration.toFixed(2)} s, audio ${p.hasAudio ? 'yes' : 'NO'})`);
  console.log(`QC report   : ${path.relative(root(), path.join(dir, 'quality-report.md'))}`);
  console.log(`previews    : ${path.relative(root(), path.join(dir, 'previews', 'contact-sheet.jpg'))}`);
  console.log(`mock report : ${path.relative(root(), a.reportFile)}`);
  console.log('\nNothing was uploaded and no paid API was called.');
  return 0;
}

main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e: unknown) => {
  const err = e as Error;
  console.error(err instanceof ConfigError ? err.message : `error: ${err.message}`);
  if (process.env.YF_DEBUG) console.error(err.stack);
  process.exitCode = 1;
});
