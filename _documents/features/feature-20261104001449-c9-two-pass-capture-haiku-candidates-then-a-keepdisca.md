---
id: FEAT-20261104001449-c9
title: Two-pass capture: Haiku candidates then a keep/discard judge with reason codes
status: planned
date: 2026-11-04
links: []
tags: ["capture", "judge", "quality", "inbox:127951b6636d"]
---

The replay harness exists: scripts/eval-arms-sample/run/judge/report.mjs (extraction-arms experiment, including pass-2 arms A3-A6) and scripts/eval-routing-replay.mjs (replay over human-marked windows, --fresh sheet, --score keep-rate). Results (.flow/memory-extraction-eval/report.md, human-check-results.md): on 40 human-checked memories neither pass-2 filter predicted the human keep call (both-keep 2/10 vs both-discard 2/10), and the Opus judge's useful rate is not a valid quality proxy (63% useful vs 22% human keep). Next step: the user marks .flow/memory-extraction-eval/routing-fresh-check.md (104 items), then --score; decide on a second pass only if the keep-rate gap justifies it.
