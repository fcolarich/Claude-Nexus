---
id: ADR-20261019225703-02
title: Capture-time expansion and session-attributed tool recalls
type: adr
date: 2026-10-19
status: accepted
supersedes: null
tags: ["capture", "dedup", "recall", "ledger"]
---

**Decision:** When a captured candidate hits a live memory at cosine >= dedup threshold and carries strict identifiers (paths, dotted names, CONST_NAMES) the match lacks, reflect merges the two with distill mergePrompt, inserts the merged row with set-unioned identifiers, gates it against both source vectors (MERGE_COVERAGE_FLOOR) and supersedes the match with a conditional UPDATE. Any failure falls back to touch-only. nexus_search and nexus_recall output carries memory ids; a PostToolUse hook (dist/capture/tool-recall-hook.js) adds them to the session recall-state file and ledgers them as source mcp with the session id, so the Haiku feedback judge scores explicit recalls too.

**Alternatives:** Union identifiers only and re-queue distill: cheaper, but new facts wait for the next manual sweep. Plumbing session_id through the MCP tools: the server has no session context; the hook payload does. A new tool source value: needs a recall_events table rebuild; mcp rows were already purged so the value is reusable.

**Reason:** Near-duplicate captures were dropped, so their new details were lost until distill. Explicit recall usefulness was never measured.
