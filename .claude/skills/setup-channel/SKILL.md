---
name: setup-channel
description: Help the owner configure a new or existing YouTube Factory channel interactively (channel.json, brand.md, content-strategy.md, assets, voice, schedules), then validate it.
---

# Set up a channel

Use this when the owner asks (in an interactive Claude Code session) to create or configure a channel.
The quickest path is `npm run channel:new` (interactive CLI); this skill is for doing it conversationally.

1. Ask only for what is missing: name, id, niche(s), language, timezone, audience, formats
   (Shorts / long-form / both), animation skill (folders in `animation-skills/`), brand instructions and
   assets, ElevenLabs voice, schedules, publishing mode, analytics time, learning preferences.
   Everything can be skipped and set later.
2. Start from `channels/_template/` (copy it to `channels/<id>/`). Never copy another channel's
   credentials, analytics or videos (use `npm run channel:clone -- <src> <dst>` for clones).
3. Brand (`brand.md`) = WHAT it looks/sounds like. Animation skill = HOW it is produced. Keep them separate.
   Do not invent exact colours, fonts, voice IDs or characters: write "PROVIDE" where unknown.
4. Safe defaults: `enabled: false`, all schedules disabled, `publishingMode: "private"`,
   `allowPublicPublishing: false`, approvals on. Only change these when the owner explicitly asks.
5. Voice: `npm run voices:list` shows the account's voices (the owner runs it; it needs the API key).
6. YouTube: the owner runs `npm run youtube:connect -- <id>` (browser sign-in). Never handle tokens yourself.
7. Finish with `npm run channel:validate -- <id>` and show the result.
