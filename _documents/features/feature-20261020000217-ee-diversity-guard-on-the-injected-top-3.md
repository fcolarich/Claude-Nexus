---
id: FEAT-20261020000217-ee
title: Diversity guard on the injected top 3
status: planned
date: 2026-10-20
links: ["FEAT-20260924220817-24"]
tags: ["recall", "ranking"]
---

After rerank and quality weighting, skip a candidate whose stored vector is above about 0.88 cosine to an already selected item, so near-duplicates that survived the dedup gate stop spending two of the three slots. Slot 3 helps only about 14% of the time, so that is where the gain is. Change point: src/core/recall.ts at the finalCandidates slice; FTS-only candidates have no vector loaded there. Risk: two complementary memories on one topic could be collapsed; measure on the refreshed eval corpus first and keep the prompt_limit 3 cap. Source: vault atoms Source-level Best-Chunk Selection and Submodular Search Deduplication.
