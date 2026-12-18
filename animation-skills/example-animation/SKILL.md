---
name: example-animation
description: Offline kinetic-text animation skill (pure Node renderer + ffmpeg). Use it to test the framework end to end, or as a template for a real animation skill.
---

# Example animation skill

A small, original, dependency-free style: one big statement or equation per scene on a
two-colour gradient, a growing accent underline, an optional caption line, a breathing
"presenter dot" and a progress bar. It exists so the framework can be tested without any
private brand assets. Replace it with a real skill per channel (see README.md).

## Inputs you get (from the job directory)
- `script.txt`: the approved narration.
- `storyboard.json`: scenes with `narration`, `visual`, optional `onScreenText` and `style`.
- `audio-timestamps.json`: real word timings (`words: [{w, s, e}]`, seconds).
- `scene-timings.json`: storyboard scenes already mapped onto the real narration timing.
- Channel brand profile (`channels/<id>/brand.md`) and assets folder.
- Width, height, fps and target duration (in the prompt).

## Method
1. Read `scene-timings.json`. Keep its scene boundaries: they come from the real voice.
2. For every scene write one card: `text` = the scene's `onScreenText` (short: max ~16 characters
   per line, 1-2 lines; equations work best). Add a `caption` (max ~40 characters) only when it adds
   information the big text does not show.
3. Pick a `style` per scene: `pop` for reveals and answers, `slide` for new steps, `type` for
   equations that build up. Do not use the same style three times in a row.
4. Take the colours from brand.md when it gives hex values (`theme.background` = two colours,
   `theme.text`, `theme.accent`); otherwise keep the defaults below.
5. The last scene must end at or after the end of the narration (scene-timings already includes
   a short tail).

## Output contract
Write `animation/scenes.json`:
```json
{
  "theme": { "background": ["#16112b", "#3a1f78"], "text": "#ffffff", "accent": "#ffd54a" },
  "scenes": [
    { "start": 0, "end": 2.4, "text": "23 × 11 = ?", "style": "pop" },
    { "start": 2.4, "end": 5.1, "text": "2 _ 3", "caption": "Pull the digits apart", "style": "slide" }
  ]
}
```
Supported characters: A-Z, 0-9, space and `. , ! ? : ' " - + = × ÷ / % ( ) √ ^ < > # & * _`.
Lower case is drawn as upper case.

Then render (this exact command is allowed):
```
node animation-skills/example-animation/render.ts --scenes <job>/animation/scenes.json --out <job>/animation/video.mp4 --width <W> --height <H> --fps <FPS>
```
Finally write `animation/render-report.json`:
```json
{ "video": "animation/video.mp4", "audioIncluded": false, "notes": "what you made and any limitations" }
```
`audioIncluded: false` means the framework will mux the narration (and the brand music, if any)
and normalise loudness. The video must be exactly the requested width x height.

## Quality checks before you finish
- Every scene's text is readable (short lines) and mathematically identical to the script.
- No scene shorter than 0.8 s.
- The render command exited successfully and `video.mp4` exists.
