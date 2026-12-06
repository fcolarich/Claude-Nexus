---
id: FEAT-20261206191506-5f
title: Immutable memory version log for merges, distill rewrites and retires
status: implemented
date: 2026-12-06
links: ["PROP-20261013-011859", "FEAT-20261104001442-d0", "src/core/memory-versions.ts", "ADR-20261206192942-9e"]
tags: ["storage", "distill", "audit"]
---

Append-only memory_versions table written whenever a memory body changes or a memory is retired: memory id, old body, new body, reason (consolidate, distill, edit, retire, governance), actor and timestamp. Distill merges are known to drop about 30% of identifiers while the sweep counters look green; today the old text is gone once the rewrite lands. The log makes that loss auditable and recoverable (restore or re-merge from the old body) and gives rollback-distill a per-memory source. Source: PROP-20261013-011859 (Immutable memory version log with correction).
