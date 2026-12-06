---
id: ADR-20261206192942-9e
title: Append-only memory_versions log written in the same transaction as every text change
type: adr
date: 2026-12-06
status: accepted
supersedes: null
tags: ["memory-versions", "schema", "migration", "distill", "consolidate", "audit"]
---

**Decision:** Add migration 28 table memory_versions (id, memory_id, old/new title, old/new body, reason, actor, created_at) with no foreign key, so deleting a memory never cascades to its history. src/core/memory-versions.ts exposes recordMemoryVersion (no-op when title and body are unchanged) and getMemoryVersions. Rows are only ever inserted, written in the same transaction as the change at: distill rewrite and merge, consolidate merge and prune, governance contradiction supersede, retireMemory, deleteMemory, and capture-merge in src/capture/expand.ts. Web edits in src/web/server.ts are not hooked yet.

**Alternatives:** Snapshot columns on the memories row (overwritten by the next change, no chain). Per-memory JSON history column (not queryable, lost on delete). Log only distill rewrites (merge, supersede and delete paths also lose text). A foreign key with cascade (history would vanish with the memory).

**Reason:** Distill drops about 30% of identifiers in merged output and the old text was unrecoverable, so a bad rewrite could not be audited or reverted. Writing in the same transaction keeps the log consistent with the memory state; no FK keeps the record of deleted memories.
