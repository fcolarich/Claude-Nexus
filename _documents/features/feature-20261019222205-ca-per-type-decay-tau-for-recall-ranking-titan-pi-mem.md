---
id: FEAT-20261019222205-ca
title: Per-type decay tau for recall ranking (titan-pi-memory kind taxonomy)
status: planned
date: 2026-10-19
links: []
tags: ["recall", "decay", "vault"]
---

Needs research: compare nexus decay_class against vault cluster CLUSTER-122 (score = similarity x exp(-age/tau_kind), nine kinds, tau 0.90 decision to 0.35 issue). Ledger 2026-10: tool_quirk 15% and preference 13.5% of memories ever recalled vs ~6-7% for convention, decision, insight, failure, so type-specific decay may matter. Needs an eval against the recall corpus before any change.

**Note (2026-12-23):** Measured, live decay unchanged. Slowing every schedule 8x raises the share of queries with a relevant memory in the top 3 from 23% to 28% but lowers precision from 0.54 to 0.48. Gold labels ignore freshness, so the cost of injecting outdated memories is not measured, and the variants slowed all classes alike, not per memory type. Next step: label whether old implementation memories are still true.
