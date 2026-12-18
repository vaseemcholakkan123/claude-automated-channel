---
name: improve-strategy
description: Turn a YouTube Factory channel's analytics and insights into a validated strategy proposal (minor/major changes + simple experiments). Code validates and applies it; you only propose.
---

# Improve strategy

You PROPOSE; code decides. You cannot edit `brand.md`, `content-strategy.md` or `channel.json`.
Read the latest reports and insights, `analytics/*.summary.json`, `learned-strategy.md` (what is already
known), `strategy-history/changes.jsonl` (what changed before) and active `experiments/*.json`.

## Rules
- Only well-supported, low-risk findings are "minor" (e.g. "open with the result first for arithmetic
  tricks", "keep Shorts under 60 s for single-trick topics").
- Niche, voice, brand, format, audience or publishing-frequency changes are always "major" (the owner decides).
- `sampleSize` = number of comparable videos behind the finding. Below 3 = weak evidence.
- Do not repeat a finding already in learned-strategy.md unless the new evidence changes it.
- Prefer experiments over conclusions when evidence is thin. Keep experiments simple: one variable,
  a control and a variant, a success metric, and a minimum number of videos.
- Correlation is not causation.

## Output: the proposal file named in the prompt
```json
{
  "date": "YYYY-MM-DD",
  "basedOn": "reports/<date>.md",
  "changes": [
    { "id": "c-<date>-1", "type": "minor", "category": "hook | topic | duration | script | visuals | publishing-time | other",
      "target": "learned-strategy.md", "text": "one or two sentences, no headings",
      "evidence": "numbers, ages, comparison", "sampleSize": 4, "confidence": "weak | moderate | strong" }
  ],
  "experiments": [
    { "id": "exp-<date>-hook", "hypothesis": "...", "variable": "hook type", "control": "question hook",
      "variant": "result-first hook", "successMetric": "averageViewPercentage at day 3", "minVideos": 4 }
  ]
}
```
`target` must be `learned-strategy.md`. An empty `changes` array is a valid answer.
