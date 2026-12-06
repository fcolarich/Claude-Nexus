---
id: ADR-20261206175747-74
title: Dead-weight retirement
type: adr
date: 2026-12-06
status: accepted
supersedes: null
tags: ["governance", "retirement", "consolidate", "dead-weight"]
---

**Decision:** retireDeadWeight (governance.ts) runs in consolidateMemories right after retireNeverHelped and retires live memories matching these rules, checked in order (a memory matching several is reported once): never_helped - confidence at CONFIDENCE_FLOOR and at least DEAD_MIN_JUDGED = 5 judged recall_events since creation, 0 helped; unreviewed - review_status 'pending' for more than 30 days (recall only reads approved rows and nobody reviews pending ones). Every retirement goes through retireMemory (reason 'dead-weight', restorable from memories_retired) and writes a 'stale' diagnostics row; the consolidate result carries both counts. scripts/retire-dead-weight.mjs runs the same rules by hand: dry-run by default, --apply snapshots via VACUUM INTO first.

**Alternatives:** A never_recalled rule (no recall_events, older than 90 days, not load_at_init) was built and dropped before release: it would have retired 1,065 live memories (about 40%) on non-use alone, which DDR-20261019225703-8b rejects (non-use is not irrelevance, recall is query-driven). A test now pins that old never-recalled memories are kept. Keeping only the confidence floor from DDR-20261019225703-8b left floored memories and stale pending rows live forever.

**Reason:** Of 2,694 live memories, 1,804 were never injected, 768 were injected but never helped, and about 122 ever helped. 561 live memories were still pending, the oldest 190 days old.
