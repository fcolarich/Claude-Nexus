---
id: FEAT-20261020000217-ee
title: Diversity guard on the injected top 3
status: implemented
date: 2026-10-20
links: ["FEAT-20260924220817-24", "DDR-20261206195122-ba"]
tags: ["recall", "ranking"]
---

Implemented 2026-12-06 (1f1673f), default OFF. recall.diversity_cosine (0 = off): after the quality sort and min_score floor, diversify() skips a candidate whose stored vector is above the threshold to an already selected one; FTS-only candidates without a vector are never skipped. Retrieval eval on a snapshot: at 0.88 every stratum is identical to off (all hit_top3 0.192, mrr 0.185), so no measurable gain on the current (stale) corpus. Re-measure after the corpus refresh (FEAT-20260924220817-24) with near-duplicate top-3 cases before turning it on.
