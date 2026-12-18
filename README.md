# YouTube Factory (claude-automated-channel)

A small, local framework that runs a YouTube channel's production with Claude Code:
**research → script → ElevenLabs voice → animation → quality control → YouTube upload/scheduling →
daily analytics → strategy improvement**. You approve the script and the final video by default.

- One framework, many channels: a channel is a folder of config, brand docs and assets
  (`channels/<id>/`) plus an animation skill (`animation-skills/<name>/`).
- TypeScript on Node 24, no build step, **zero runtime dependencies**. Files on disk are the database.
- Claude Code (`claude -p`) is the creative engine. It gets a narrow tool allowlist per step and never
  sees credentials or publishes anything. Deterministic code does the paid and publishing calls.
- Runs on a Mac or a Linux VPS; `cron` calls `npm run tick`.

## Quick start (10 minutes, offline)

```bash
git clone https://github.com/vaseemcholakkan123/claude-automated-channel.git
cd claude-automated-channel
nvm use            # Node 24 (.nvmrc)
npm install        # dev tools only (typescript, @types/node)
npm run setup      # checks node, ffmpeg, ffprobe, claude; creates .env
npm run demo       # full offline run: mocked Claude/TTS/YouTube, real render + QC
npm test           # 40 tests, all external APIs mocked
```
`npm run demo` makes a real, playable 1080x1920 video at `data/demo/videos/<job>/final.mp4` with captions,
a QC report and preview frames. Everything mocked is labelled **MOCK**; nothing is uploaded or billed.

## How it works

```
 npm run create / tick
        │
 planned → researching → scripting → [awaiting_script_approval] → generating_audio
        → animating → rendering → quality_check → [awaiting_video_approval] → ready
        → uploading → scheduled | published                 (any step → failed)
```
Each video gets a folder `data/<channel>/videos/<YYYY-MM-DD-slug>/`:

| File | Made by |
|---|---|
| `job.json` | status, completed steps, retries, Claude session ids, approvals, YouTube id, strategy version, experiment |
| `research.md`, `script.txt`, `storyboard.json`, `metadata.json`, `claims.json` | Claude (create-script skill); validated by code |
| `voiceover.mp3`, `audio-timestamps.json`, `voiceover-metadata.json` | ElevenLabs (with-timestamps endpoint), cached |
| `scene-timings.json` | code: storyboard scenes mapped onto the real voice timing |
| `animation/…`, `animation/render-report.json` | Claude following the channel's animation skill |
| `final.mp4`, `captions.srt` | ffmpeg mux + loudness normalisation; SRT from word timings |
| `quality-report.md`, `previews/`, `review.json` | ffmpeg checks + Claude's visual review of the frames |

**Resume is automatic.** Steps are skipped when their outputs exist, so a crash, reboot or usage limit
continues from the last completed step; a good voiceover or render is never regenerated.

**Checks done by code, not trust:**
- The script must be pure narration (no headings, brackets, timestamps or stage directions). The storyboard narration must match it word for word.
- Every numeric claim in `claims.json` is re-computed by a safe evaluator, and the job fails on any mismatch.
- QC checks resolution, fps, the audio track, duration vs the narration, long silences, black frames, freezes, loudness and true peak, and caption timing.
- A failed QC gets a limited number of targeted fixes (`limits.maxRetries`), then it stops for you.

## Prerequisites
- Node 24+ (`nvm install 24`), ffmpeg and ffprobe (`brew install ffmpeg` / `apt install ffmpeg`).
- Claude Code CLI, logged in (`claude` then `/login`). Your subscription is used by default.
- For real videos: an ElevenLabs API key. For publishing and analytics: a Google Cloud OAuth client.

## Claude Code setup
- Default: **subscription mode** (`factory.json` → `claude.auth: "subscription"`). The framework *removes*
  `ANTHROPIC_API_KEY` from Claude's environment, so usage never silently moves to a paid API key.
- Optional API-key mode: set `claude.auth: "api-key"`, put `ANTHROPIC_API_KEY` in `.env`, and optionally cap spend with
  `claude.maxUsdPerDay`.
- Usage or rate limits pause the job (`blocked` until the reset time). Nothing is lost and no retry is spent.
  `npm run resume -- <JOB>` continues it, and so does the next `tick` after the reset.
- Each run is restricted:
  - `--restricted`, `--permission-mode dontAsk`, `--strict-mcp-config` (no MCP servers), and per-step `--tools`/`--allowedTools`
  - edits only inside the job folder
  - Bash only for commands the animation skill declares
  - `.env` and token folders are denied
- Tune turns and timeouts in `factory.json` → `claude.maxTurns` / `timeoutMinutes`.

## ElevenLabs setup
1. Create a key at elevenlabs.io → Settings → API Keys and put it in `.env` as `ELEVENLABS_API_KEY`.
2. `npm run voices:list`, then copy a voice id into `channels/<id>/channel.json` → `voice.voiceId`.
   Optionally set `voice.modelId` and `voice.settings` (stability, similarity_boost, style, speed…).
3. Narration uses `POST /v1/text-to-speech/{voice_id}/with-timestamps`. Character timings become word timings, so
   animation is synced to the real audio. Results are cached by text + voice + settings.
4. Optional budget: `factory.json` → `limits.elevenlabsMaxCharactersPerMonth` (0 = no cap). Usage is logged in
   `data/_usage/<month>.json`. Credit cost depends on your plan, so the logs show characters, not money.
5. Only use voices you are authorised to use. The framework never clones voices.

## Google OAuth and YouTube API setup
1. In Google Cloud Console, create a project and enable **YouTube Data API v3** and **YouTube Analytics API**.
2. On the OAuth consent screen, choose External and add yourself as a test user.
3. Under Credentials, create an OAuth client ID with application type **Desktop app**. Put its id and secret in `.env`
   (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`).
4. Run `npm run youtube:connect -- <channel>`. A browser opens: sign in, and pick the right brand channel.
   - The framework checks that the account manages the channel in `channel.json`. If `youtube.channelId` is empty, it fills it in.
   - Tokens are stored per channel **outside the repo** in `~/.config/youtube-factory/<channel>/token.json` (mode 600).
5. **Important:** Google restricts videos uploaded through an **unverified/unaudited** API project to
   *private*. To publish publicly through the API, the project must pass YouTube's API compliance audit.
   Until then, keep `publishingMode: "private"` and switch videos to public in YouTube Studio.
6. Quota: uploads are among the most expensive calls against the default daily quota (check Google's quota
   calculator for current costs). Quota errors are reported as real failures.

## Importing an animation skill
An animation skill is a folder `animation-skills/<name>/` containing:
- `SKILL.md`: the method, in whatever technology you use (Remotion, Manim, Blender, ffmpeg…).
- `skill.json`: the commands Claude may run (`allowedBash`, e.g. `"npx remotion render *"`) and any external
  project folder it builds in (`addDirs`).
- examples.

The contract is the same for every skill: write `animation/render-report.json` as
`{ "video": "animation/x.mp4", "audioIncluded": false }`. See `animation-skills/example-animation/README.md`.
Point a channel at it with `"animationSkill": "<name>"`.

> Professor Zog's own animation skill (the Remotion project) is imported separately. Until then
> `channels/professor-zog` uses `example-animation`.

## Creating a channel
- `npm run channel:new` runs an interactive setup, and every step can be skipped. It covers name, id, niche, language, timezone, audience,
  formats, animation skill, brand file and assets, voice, YouTube connection, schedules, publishing mode, analytics time
  and learning preferences.
- `npm run channel:clone -- professor-zog my-new-channel --name "My New Channel"` copies config, brand docs
  and assets. It never copies credentials, private assets, analytics, videos, the YouTube id or learned strategy.
- `npm run channel:validate -- <id>` gives readable errors and warnings.
- New channels are **disabled, private, unscheduled, with approvals on**. Set `"enabled": true` when ready.

### Brand profile (`channels/<id>/brand.md`) vs animation skill
The brand says **what** the channel looks and sounds like: colours, fonts, mascot, captions, effects, audio, hooks, tone,
and things to avoid. The animation skill says **how** to produce it. Put licensed assets in `channels/<id>/assets/`
(and anything you must not commit in `assets/private/`, which git ignores). The owner controls `content-strategy.md`.
`learned-strategy.md` holds the evidence-backed findings.

## Producing the first video
```bash
npm run research -- professor-zog                      # ranked ideas -> data/professor-zog/ideas/
npm run create -- professor-zog --format shorts        # best idea from the backlog
npm run create -- professor-zog --topic "Cube root trick" --format shorts
npm run status -- professor-zog
```
Add `--dry-run` to any command to rehearse it with mocked providers and no costs.

## Reviewing and approving
```bash
# after the script step (before any paid voice generation):
npm run approve -- <JOB> --stage script
npm run revise  -- <JOB> --stage script --notes "shorter hook; second example should open with the twist"
# after QC:
npm run approve -- <JOB> --stage video
npm run revise  -- <JOB> --stage video --notes "answer reveal needs the glow burst; slower at 0:12"
npm run resume  -- <JOB>    # after a pause, failure or fixing a credential
```
A revision resumes the same Claude session with your notes and keeps everything upstream, such as the voice on a video revision.

## Publishing
```bash
npm run publish -- <JOB>                                    # channel default (private)
npm run publish -- <JOB> --mode unlisted
npm run publish -- <JOB> --mode scheduled --at "2026-12-24 08:00" --confirm-public   # channel timezone
```
- Scheduled means a **private** upload plus a future `publishAt`. Times in the past, or less than 15 minutes ahead, are refused.
- Public or scheduled publishing needs `youtube.allowPublicPublishing: true` in channel.json, or `--confirm-public`.
- Required approvals are enforced. Mock (dry-run) jobs can never be uploaded.
- Uploads are resumable. The session is saved before any bytes go up, and a retry first asks YouTube what it already
  has, then looks for an identical upload in your channel, so a lost response never causes a duplicate.
- Title, description, tags, category, made-for-kids and the synthetic-media flag come from `metadata.json` and `channel.json`.
  A `thumbnail.png` or `thumbnail.jpg` in the job folder is uploaded, and so is the `.srt` (`youtube.uploadCaptions`).

## Daily analytics and self-improvement
```bash
npm run analyze -- professor-zog   # snapshot + summary + report (+ Claude insights)
npm run report  -- professor-zog
npm run improve -- professor-zog   # Claude proposes; code validates and applies or queues
npm run strategy:approve -- professor-zog <CHANGE_ID>
```
- **Public metrics** come from the Data API: views, likes, comments, subscribers.
- **Owner metrics** come from the Analytics API: views, engaged views, watch time, AVD, AVP, likes, comments, shares, and subscribers gained/lost. Revenue is included only with `analytics.includeRevenue`.
- Retention curves, swipe-away rate and CTR are listed as unavailable, never invented.
- The summary compares Shorts and long-form **separately**, at the **same age** (day 1/3/7/28), against the channel median.
  It flags breakouts at 3x the median, with at least 3 comparable videos.
- Strategy rules:
  - `brand.md` and `content-strategy.md` are never changed automatically.
  - Niche, voice, brand, format, audience or frequency changes always wait for you.
  - Findings based on fewer than 3 videos are labelled weak and never auto-applied.
  - Minor findings are applied only if `learning.autoApplyMinorChanges` is on. Each one gets a dated entry with its evidence, and a snapshot goes into
    `data/<id>/strategy-history/`.

## Scheduling (cron)
Turn on `schedule.development`, `schedule.publishing` and/or `schedule.analysis` in channel.json. All times use the channel's
timezone. Then run the tick every 15 minutes:
```bash
crontab -e
*/15 * * * * /path/to/claude-automated-channel/scripts/tick.sh
```
On macOS you can use launchd instead (it is more reliable than cron when the lid closes). Save this as
`~/Library/LaunchAgents/com.youtube-factory.tick.plist`, then run `launchctl load` on it:
```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.youtube-factory.tick</string>
  <key>ProgramArguments</key><array><string>/path/to/claude-automated-channel/scripts/tick.sh</string></array>
  <key>StartInterval</key><integer>900</integer>
</dict></plist>
```
What a tick does for each enabled channel, in order:
1. **Publishing.**
   - In scheduled mode it uploads ready videos up to 72 h ahead, each with `publishAt` set to the slot time, so a long render never makes a slot late.
   - In other modes it publishes within 90 min of the slot.
   - Interrupted uploads are reconciled first.
2. **Analytics, then improvement**, when due.
3. **Development slots** create jobs, up to `count`, `maxVideosPerDay` and `maxConcurrentJobs`, taking topics from the idea backlog. If the backlog is empty, it runs research first.
4. **Active jobs** move forward until an approval gate.

**Missed slots, failures, retries and approvals:**
- Every slot is recorded in `data/<id>/schedule-ledger.json`, so it never runs twice.
- A slot whose time passed while nothing was running is recorded as **missed** and is **not** run late, so nothing is published at an unexpected time.
- A failed step retries up to `maxRetries`, then the job is `failed` with the error in `job.json`. Fix the cause, then run `npm run resume`.
- A failed publish is retried on later ticks until the slot passes.
- Jobs waiting for approval just wait. Each tick lists them in its log (`data/_logs/tick.log`) and in `npm run status`.
- Overlapping ticks exit immediately because of the lock.

## Cost control and security
- `factory.json` → `limits`: `maxVideosPerDay`, `maxConcurrentJobs`, `maxRetries`, `elevenlabsMaxCharactersPerMonth`.
  `claude.maxUsdPerDay` applies in API-key mode only.
- Claude's cost figures (`total_cost_usd` from Claude Code) are logged in `data/_usage/` as *reported* costs. In
  subscription mode they are not a bill.
- `--dry-run` never calls a paid or publishing endpoint. The single HTTP gateway (`src/net.ts`) refuses all network
  calls, Claude is mocked, and the tests prove it.
- Secrets live in `.env` (ignored by git) and `~/.config/youtube-factory/`. `.env.example` has no real values.
- Web pages, comments and analytics titles are passed to Claude as untrusted data, and they cannot change rules.

## Cloning the framework
The whole system is the repo plus `.env` plus the token folder. Clone it, run `npm install`, fill in `.env`, then run `youtube:connect` per
channel. Copy `data/` too if you want the history. For a second channel, add a folder in `channels/` and, if needed, an animation skill. No code
changes are required.

## Troubleshooting
| Symptom | Fix |
|---|---|
| `claude: command not found` in cron | `scripts/tick.sh` adds `~/.local/bin` and Homebrew to PATH; adjust it if Claude is elsewhere |
| Job `blocked` | Claude usage limit. It resumes after the reset, or run `npm run resume -- <JOB>` |
| Job `failed` at `script` | See `job.json` → `error`. Usually a claim mismatch or the storyboard ≠ script; `npm run revise -- <JOB> --stage script --notes "..."` |
| QC: loudness / silence / black frames | Read `quality-report.md`; `npm run revise -- <JOB> --stage video --notes "..."` |
| `uploads are restricted to private` / 403 | Unaudited API project (see the YouTube setup above) |
| `quotaExceeded` | Daily API quota used up; the next tick retries |
| `connected account … not UC…` | You signed in with the wrong account or brand channel; run `youtube:connect` again |
| Dates or times look wrong | Check `timezone` in channel.json (IANA name, e.g. `Asia/Kolkata`) |

Set `YF_DEBUG=1` for stack traces.

## Commands
`npm run` + `setup`, `channel:new`, `channel:list`, `channel:clone`, `channel:validate`, `youtube:connect`, `voices:list`,
`research`, `create`, `status`, `approve`, `revise`, `resume`, `publish`, `analyze`, `improve`, `strategy:approve`,
`report`, `tick`, `demo`, `typecheck`, `test`. Pass arguments after `--`, for example `npm run status -- professor-zog`.
