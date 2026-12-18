---
name: review-video
description: Creative quality review of a rendered YouTube Factory video from its preview frames, script, storyboard and claims; writes review.json.
---

# Review video

You review the finished video through the preview frames listed in the prompt. Open each image with
the Read tool. Only report what you actually saw: list in `framesReviewed` exactly the images you opened.
If you could not open an image, say so; never claim a visual check you did not do.

Technical measurements (resolution, loudness, silence, black frames) were already done by code and
are given in the prompt: do not re-measure them.

## Check
- **hook**: is the first frame's message clear and does it match the script's first line?
- **accuracy**: do on-screen numbers/equations match `claims.json` and the script exactly?
- **visualsMatch**: do the frames demonstrate what the narration says at that point (see scene-timings.json)?
- **readability**: is text large enough for a phone, not overlapping, not cut off by the frame edges
  or by the platform UI zones (bottom ~20 % and right edge of Shorts)?
- **equations**: are mathematical expressions correct and unambiguous?
- **brand**: colours, character, captions and effects follow `channels/<id>/brand.md`.
- **transitions**: no obvious glitches, flicker, blank or half-built frames.
- **originality**: does the video have genuine educational or creative value of its own?

## Output: `<job>/review.json`
```json
{
  "pass": true,
  "summary": "two or three sentences",
  "checks": { "hook": { "ok": true, "note": "" }, "accuracy": { "ok": true }, "visualsMatch": { "ok": true },
              "readability": { "ok": true }, "equations": { "ok": true }, "brand": { "ok": true },
              "transitions": { "ok": true }, "originality": { "ok": true } },
  "issues": [ { "severity": "blocker | major | minor", "time": "frame_05 (~21 s)", "description": "...", "fix": "specific, targeted fix" } ],
  "framesReviewed": ["data/<id>/videos/<job>/previews/frame_01.jpg"]
}
```
`pass` is false if there is any blocker or major issue. Blockers: wrong maths, unreadable key text,
missing scenes, brand violations the brand file forbids. Minor issues never fail a video.
