---
id: FEAT-002
title: Evaluate a stronger cross-encoder than the shared bge-reranker-v2-m3 for prompt-driven recall
status: implemented
date: 2026-07-26
links: ["ADR-012", "ADR-20260924203653-63"]
tags: ["recall", "reranker", "search", "needs-research"]
---

Built the comparison tooling; the comparison itself has not been run. Since ADR-20260924203653-63, src/core/reranker.ts reranks prompt-driven recall with bge-reranker-v2-m3 on llama.cpp, the single resident llama-swap instance shared with uber-db (jina-reranker-v2 and its Python server were retired as 12-16x slower). To make a fair comparison possible, `scripts/rerank-eval.mjs` scores the same production candidate pool with several llama.cpp /rerank endpoints (AUC, recall@5, MRR, latency; commit 564ee88) and `reranker.score` handles logit versus probability outputs, bge versus qwen3 (commit 0c42276). Whether a stronger model (jina-reranker-v3, Qwen3-Reranker, a newer bge) beats bge-reranker-v2-m3 at acceptable cost is tracked in FEAT-050, which needs the refreshed eval corpus (FEAT-040) because the old gold labels were too loose to judge model differences.
