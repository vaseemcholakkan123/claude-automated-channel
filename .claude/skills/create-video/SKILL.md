---
name: create-video
description: Produce the animation for one YouTube Factory job by following the channel's selected animation skill, synchronised to the real voiceover timing.
---

# Create video

## Read first
1. The animation skill named in the prompt: `animation-skills/<name>/SKILL.md` (+ README, examples, skill.json).
   It defines HOW to animate and which commands you may run. Follow it exactly.
2. `channels/<id>/brand.md`: WHAT the channel looks and sounds like. Brand rules win over skill defaults.
3. In the job directory: `script.txt`, `storyboard.json`, `audio-timestamps.json` (word timings),
   `scene-timings.json` (scenes mapped to real time), `metadata.json`.

## Rules
- Plan scene by scene from `scene-timings.json`; visual beats land on the words they illustrate
  (use `audio-timestamps.json`). Never rely on estimated durations.
- Use only the channel's assets (`channels/<id>/assets/`), assets you generate yourself, or assets the
  skill provides. Never download or reuse other creators' videos, music or artwork.
- Keep every source file you create under `<job>/animation/` (or the skill's declared workspace) so
  individual scenes can be fixed later without redoing everything.
- Only run the commands the animation skill allows. You have no network publishing ability and must
  not try to obtain one.
- Respect the requested width, height and fps exactly.

## Output contract (required)
`<job>/animation/render-report.json`:
```json
{ "video": "animation/<file>.mp4", "audioIncluded": false, "scenes": 6, "notes": "what was built, known limitations" }
```
- `video` is relative to the job directory and must exist.
- `audioIncluded: false` -> the framework muxes the narration (+ brand music) and normalises loudness.
  `true` -> your video already has the final mix (narration + music + SFX); it will only be normalised.

## Fix rounds
If the prompt lists QUALITY CONTROL problems or an OWNER REVISION, make targeted fixes to the affected
scenes, re-render, and update render-report.json. Do not start over unless asked.
