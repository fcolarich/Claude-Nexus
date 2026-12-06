---
id: DDR-20261206192958-b6
title: Keep the asymmetric mxbai query prefix off (embedding.query_prefix defaults to empty)
type: ddr
date: 2026-12-06
status: accepted
supersedes: null
tags: ["embeddings", "eval", "query-prefix", "recall"]
---

**Decision:** embedding.query_prefix config and generateQueryEmbedding (src/core/embeddings.ts) are used on the query embedding paths, but the default is '' (off). Eval showed no gain: hit@3 0.192 in both arms, precision 0.548 to 0.516 with the prefix.

**Alternatives:** Enable the mxbai query prefix by default. Not shipping the config knob at all.

**Reason:** No measured retrieval gain (hit@3 identical at 0.192) and precision dropped from 0.548 to 0.516. The knob stays so it can be re-tested with a different model or prefix.
