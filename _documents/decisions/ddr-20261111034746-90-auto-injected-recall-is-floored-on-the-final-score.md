---
id: DDR-20261111034746-90
title: Auto-injected recall is floored on the final score (recall.min_score 0.1)
type: ddr
date: 2026-11-11
status: accepted
supersedes: null
tags: ["recall", "injection", "decay", "inbox:7904af3119e6"]
---

**Decision:** Prompt-time auto-injection drops memories whose final score (rerank x decayed confidence x help rate) is below recall.min_score = 0.1. The floor applies only when the reranker is on.

**Alternatives:** Keep the earlier stance that decay only weights ranking and never filters (DDR-001's non-destructive decay); rejected for injection because low-score injections were rarely helpful.

**Reason:** Injections below 0.1 were 45% of all injections and judged helpful 9% of the time, versus 43% at 0.1 or above; memories with decayed confidence under 0.25 were helpful only 7% of the time.

Filed from capture entry (session c2cf3710-51f2-4b04-ab11-279bee3879c9).
