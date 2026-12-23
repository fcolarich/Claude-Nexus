---
id: FEAT-20261019235350-0c
title: Run the reranker comparison: stronger cross-encoder vs bge-reranker-v2-m3
status: planned
date: 2026-10-19
links: ["FEAT-002", "FEAT-20260924220817-24", "PROP-20261020-214901"]
tags: ["recall", "reranker", "eval"]
---

Needs the refreshed eval corpus (FEAT-040). Run scripts/rerank-eval.mjs on a snapshot with the current bge-reranker-v2-m3 endpoint against candidates such as jina-reranker-v3 and Qwen3-Reranker (llama.cpp GGUF through llama-swap, since one reranker serves nexus and uber-db). Compare AUC, recall@5, MRR and p50/p90 latency; the recall hook has a ~100 ms envelope for 10 candidates and uber-db sends 15 code chunks at ~25-30 ms each. Switch only on a clear gain at acceptable latency, and confirm with uber-db's own npm run eval.

**Note (2026-12-23):** Half done. bge-reranker-v2-m3 on the rebuilt corpus: AUC 0.581, r@5 0.588, MRR 0.736, 110 ms p50. The Qwen3-Reranker-0.6B run was stopped because the machine ran out of commit memory (the server took 10 GB with 8192-token buffers), so there is no comparison yet. Repeat with smaller buffers when at least 20 GB of commit is free.
