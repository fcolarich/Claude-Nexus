---
id: FEAT-20261206191507-cd
title: Per-query fusion lane weighting by prompt shape
status: implemented
date: 2026-12-06
links: ["PROP-20260818-210627", "FEAT-20261019222205-74", "DDR-20261206195122-ba"]
tags: ["recall", "fusion", "eval"]
---

Implemented 2026-12-06 (1f1673f), default OFF. recall.lane_weighting off|on: laneWeights() via extractIdentifiers gives [fts, vec, tri] = [1.5, 1, 1.5] for identifier-bearing queries and [1, 1.5, 1] for prose; rrfFuse takes per-list weights. Retrieval eval on a snapshot: prompt stratum hit_top3 0.155 -> 0.138, all 0.192 -> 0.178, identifier stratum unchanged (0.5), empty-result share 0.712 -> 0.74. Regresses, so it stays off; scripts/retrieval-eval.mjs has knobs-off / diversity-0.88 / lane-on / both-on variants for re-measuring.
