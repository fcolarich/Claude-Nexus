---
id: DDR-20261019222145-9f
title: Prompt recall injects at most 3 memories; mcp bulk recalls are not ledgered
type: ddr
date: 2026-10-19
status: accepted
supersedes: null
tags: ["recall", "ledger", "injection"]
---

**Decision:** recall.prompt_limit=3 (was 5) caps prompt-driven injection. Bulk recallMemories (mcp/dashboard) no longer writes recall_events. nexus_stats reports helped-rate by rank (prompt, 30d) and oldest pending age.

**Alternatives:** A min final-score floor (reranker x confidence x help rate): rejected, it drops relevant-but-decayed memories (decay handling test, DDR-003). Plumbing session_id into nexus_recall to judge mcp events: rejected, 58 events (3%) not worth it. Auto-expiring pending memories: rejected, nothing else auto-rejects and consolidate hard-deletes rejected rows.

**Reason:** Ledger since 2026-10-08: helped-rate by rank 40/34/14/12/12%, so slots 1-2 are strong and slots 3-5 are weak (slot 3 borderline, kept). mcp-source rows were all session_id NULL (unjudgeable) with RRF-scale scores that skew quality stats.

Amended 2026-10-19 by ADR-20261019225703-02: nexus_recall/nexus_search deliveries are ledgered again (source mcp, with session id) by the PostToolUse tool-recall hook; the bulk recallMemories function itself still writes no ledger rows.
