---
id: DDR-20261206195122-ba
title: Recall: failure memories marked 'already tried'; diversity guard and per-query lane weighting ship off
type: ddr
date: 2026-12-06
status: accepted
supersedes: null
tags: ["recall", "ranking", "rrf", "eval"]
---

**Decision:** renderFull prefixes type 'failure' (dead-end) memories with '[already tried — failed] ' in prompt-time and SessionStart injection. recall.diversity_cosine (skip a candidate above the cosine threshold to an already selected one) and recall.lane_weighting (identifier queries weight FTS/trigram 1.5, prose weights vector 1.5) are implemented and default off. Retrieval eval on a snapshot: diversity 0.88 identical to off in every stratum; lane weighting lowered the prompt stratum hit_top3 0.155 -> 0.138 and overall 0.192 -> 0.178 with the identifier stratum unchanged.

**Alternatives:** Ship both on as reasonable priors (lane weighting measurably regresses). Delete the code (the eval corpus is stale, FEAT-20260924220817-24, so a re-measure after the refresh is cheap with the knobs in place).

**Reason:** Knobs that do not improve the eval stay off. The failure marker needs no eval: it only labels what is already injected so the same dead end is not retried.
