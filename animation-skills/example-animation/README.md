# example-animation

An original, offline animation skill used for tests and the `npm run demo`.

- `render.ts`: rasterises frames in pure Node at 1/4 resolution, pipes raw RGB to ffmpeg, which upscales
  with nearest-neighbour. No fonts, no browser, no network. ~1 s of CPU per 10 s of 1080x1920 video.
- `font.ts`: an original 5x7 bitmap font.
- `skill.json`: what the animation step may run (`allowedBash`), extra directories it may edit (`addDirs`).
- `examples/scenes.json`: a sample scene file. Try:
  `node animation-skills/example-animation/render.ts --scenes animation-skills/example-animation/examples/scenes.json --out /tmp/example.mp4`

## Writing your own animation skill
Create `animation-skills/<name>/` with:
1. `SKILL.md`: the method (technology, scene rules, camera, text, transitions, assets, render commands,
   quality checks) and the same output contract: `animation/render-report.json` with
   `{ "video": "<path relative to the job dir>", "audioIncluded": true|false, "notes": "..." }`.
2. `skill.json`: `allowedBash` (exact command prefixes Claude may run, e.g. `"npx remotion render *"`),
   `addDirs` (an external project the skill builds in, e.g. `"~/animations/remotion-shorts"`), `tools`.
3. Optional `README.md` and `examples/`.
Then set `"animationSkill": "<name>"` in the channel's `channel.json`.
If the skill mixes its own audio (voice + music + SFX), set `audioIncluded: true`; the framework then
only normalises loudness instead of muxing the narration again.
