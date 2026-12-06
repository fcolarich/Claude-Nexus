---
id: ADR-20261206182458-ab
title: Prompt recall dedups per session on recall_events and records only delivered injections
type: adr
date: 2026-12-06
status: accepted
supersedes: null
tags: ["recall", "prompt-runner", "recall-events", "dedup", "daemon"]
---

**Decision:** recallByQuery excludes every memory that already has a recall_events row for opts.sessionId, from any source (prompt or mcp). Distill's recall_events_follow_supersede trigger moves rows onto merged ids, so a merged memory whose original was injected is excluded too. New opts.record (default true): prompt-runner.ts passes record: false and records the events itself after writing the injection to stdout, inline via recordRecallEvents or through the new daemon route POST /record_recall. RecallByQueryResponse gains scores (parallel to itemIds). DAEMON_PROTOCOL_VERSION goes 1 -> 2 so an old daemon, which would ignore record: false and record twice, is shut down on skew. The per-session state file stays as an extra exclude list and keeps the evaluated flag.

**Alternatives:** Pass a deadline timestamp to recallByQuery and skip recording past it: still racy at the margin. Atomic INSERT ... WHERE NOT EXISTS at record time: stops the duplicate row, not the duplicate injection. Keep the state file as the only dedup source: it loses ids to load-modify-save races between the prompt hook and tool-recall-hook, and never holds merged ids.

**Reason:** Over 30 days, 417 of 1,814 prompt recall_events that distill had not repointed (23%) were recorded but never delivered: recallByQuery recorded them, then the hook's 2s deadline won and nothing was injected, so a later real delivery looked like a repeat. The prompt hook also saves a state-file copy loaded up to 2s earlier, dropping ids the tool-recall hook added meanwhile, and merged ids were never in the state file. Residual: two prompts in the same second can both inject the same memory (5 cases in the data).
