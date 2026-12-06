---
id: FEAT-20261206191506-de
title: Asymmetric query prefix for mxbai recall embeddings
status: implemented
date: 2026-12-06
links: ["PROP-20261020-214903", "FEAT-20260924220817-24", "src/core/embeddings.ts", "DDR-20261206192958-b6"]
tags: ["recall", "embeddings", "eval"]
---

Implemented 2026-12-06 as config embedding.query_prefix (default '' = off) and generateQueryEmbedding() in src/core/embeddings.ts, used by the query paths (recallByQuery, hybridSearch, crossref); stored memory embeddings are unchanged. Retrieval eval (scripts/retrieval-eval.mjs, current variant) with the mxbai prefix 'Represent this sentence for searching relevant passages: ' off vs on: hit@3 0.192 vs 0.192, MRR 0.185 vs 0.192, precision 0.548 vs 0.516, prompt stratum flat (hit@3 0.155 both). No gain, so the default stays off. 71% of eval queries inject nothing in both arms: the bottleneck is the reranker floor, not the query embedding. Source: PROP-20261020-214903.
