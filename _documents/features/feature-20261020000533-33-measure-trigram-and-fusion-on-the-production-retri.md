---
id: FEAT-20261020000533-33
title: Measure trigram and fusion on the production retrieval path
status: implemented
date: 2026-10-20
links: ["FEAT-20260924220817-24", "FEAT-20261019222205-74"]
tags: ["recall", "eval", "fusion", "trigram"]
---

The v2 baseline (mxbai) showed trigram 0 because the fallback never fired (it needs a code-like token with zero porter hits), and fused retrieval no better than embedding alone (MRR 0.58 vs 0.63). Cause candidates: recall-eval.mjs uses its own OR-of-all-words FTS sanitizer instead of sanitizeFts5Query, the metric ignores the reranker that decides the final top 3, and plain RRF weighs FTS and vector equally. Plan: add an identifier-partial stratum (camelCase or snake_case identifiers cut mid-word, gold = memories whose body contains the full identifier); add a production-path harness that runs recallByQuery with a rerankFn capture and reports pool recall@15 plus post-rerank recall@3 and MRR; compare vector-only, current RRF, weighted RRF and a restricted-FTS-query variant. If vector-only matches the fusion on pool recall, demote FTS to an identifier-only signal.

Result (2026-10-20, 104-query corpus incl. 20 identifier-partial, mxbai, scripts/retrieval-eval.mjs, results in scripts/retrieval-eval-results.json): (1) Trigram works: on identifier-partial queries the pool recall is 1.0 with trigram versus 0.375 vector-only and 0 FTS-only. The earlier 0 came from the harness never triggering the fallback. (2) FTS is not dead weight: vector alone reaches only 0.375 pool recall (the 0.6 similarity floor leaves it a pool of ~8), fusion 0.579. Fusion variants (vector x2, FTS top 5) differ from the current RRF by less than the noise of 84-104 queries. (3) The real loss is the reranker threshold (0.2): the final injection is empty for 50% of queries (59% of prompts) and keeps only 45% of the gold that is in the pool. Threshold 0.05 gives hit-in-top-3 0.64 versus 0.43, precision 0.665 versus 0.716, 1.6 versus 0.9 injected per prompt; threshold 0 injects 3 every time at precision 0.51. Caveat: gold is Opus's judgement of relevance, not whether the assistant used the memory (live helped-rate is the check). Follow-up: trial reranker.threshold 0.05-0.10 and watch the helped-rate by rank in nexus_stats.

