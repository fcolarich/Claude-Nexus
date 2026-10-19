---
id: FEAT-20261019222205-74
title: Verify recallByQuery fusion against RRF k=60 (vault cluster Reciprocal Rank Fusion Retrieval)
status: implemented
date: 2026-10-19
links: []
tags: ["recall", "rrf", "vault"]
---

Needs research: recall.ts uses RRF_K = 60 for FTS and vector fusion; confirm the hybrid pool matches the vault recommendation (no threshold tuning, normalized lists) and whether rerank pool size 15 is still right at prompt_limit 3.
