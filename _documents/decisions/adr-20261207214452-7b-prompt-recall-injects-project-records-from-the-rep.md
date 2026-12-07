---
id: ADR-20261207214452-7b
title: Prompt recall injects project records from the repo's _documents via a Nexus-owned records index
type: adr
date: 2026-12-07
status: accepted
supersedes: null
tags: ["recall", "records", "archivist", "prompt-injection", "FEAT-065"]
---

**Decision:** Migration 32 adds a `records` table plus `records_fts`, mirrored by src/core/records.ts from <repo>/_documents/{decisions,bugs,features,notes}/*.md (reparse by mtime, at most once a minute per repo root, deleted files removed). recallByQuery takes the caller's cwd, runs an FTS lane over the project's eligible records (accepted and not superseded ADR/DDR, open or in-progress bugs, planned or in-progress features, unresolved notes; injection-guarded), and sends up to 5 record candidates in the same rerank call as the memory candidates. Records need the reranker: without a relevance verdict none is injected. Injected records are logged in recall_events with source 'archive' (memory_id = record id), which gives per-session dedup; recall_events was rebuilt to widen its source CHECK, and the ledger's injection stats exclude archive rows. The memory-to-record retire link proposed in FEAT-065 was dropped: no live memory carries such a link.

**Alternatives:** Query uber-db's HTTP /search (port 4174, bm25 mode): reuses its index but adds a second daemon to the 2 s prompt hook, needs a slug-to-project-id mapping, and was down at design time. Read _documents/records.db: it has no body text and drifts from the md files (59 feature rows vs 78 files in this repo). A bm25-only fallback when the reranker is down: keyword matches on long ADR text are noisy, and memories already follow the no-reranker-no-injection rule.

**Reason:** The archivist files decisions and failures into repo records, but prompt recall only searched memories, so those records were never surfaced. A Nexus-owned index has no new runtime dependency, an FTS lookup takes milliseconds inside the hook budget, and sharing the rerank call adds no network round trip.
