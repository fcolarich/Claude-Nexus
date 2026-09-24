---
id: FEAT-002
title: Evaluate a stronger cross-encoder than the shared bge-reranker-v2-m3 for prompt-driven recall
status: planned
date: 2026-07-26
links: ["ADR-012", "ADR-20260924203653-63"]
tags: ["recall", "reranker", "search", "needs-research"]
---

Needs research: implementation approach not yet decided. Since ADR-20260924203653-63, src/core/reranker.ts reranks prompt-driven recall with bge-reranker-v2-m3 on llama.cpp. That is the single resident llama-swap instance shared with uber-db; jina-reranker-v2 and its Python server were retired as 12-16x slower. This feature was originally "evaluate jina-reranker-v3 over v2". The open question is now whether a stronger model (jina-reranker-v3, a 0.6B listwise model with BEIR 61.94 per the synthesis KB citation ATOM-500, or a newer bge/Qwen3 reranker) beats bge-reranker-v2-m3 on nexus recall quality at an acceptable cost. Any replacement must run on llama.cpp (GGUF) through llama-swap's /rerank on the GPU, since one reranker serves both projects. Nexus's recall hook has a ~100 ms envelope for RERANK_INPUT_CAP=10 memories, and uber-db sends topN=15 code chunks at ~25-30 ms each. Evaluate with uber-db's `npm run eval` (recall@5/MRR) plus a nexus recall spot-check before switching.
