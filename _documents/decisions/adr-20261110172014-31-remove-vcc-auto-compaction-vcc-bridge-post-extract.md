---
id: ADR-20261110172014-31
title: Remove VCC auto-compaction: vcc-bridge, post-extraction parallel shrink, backfill script
type: adr
date: 2026-11-10
status: accepted
supersedes: ADR-20260820190143-a5
tags: ["capture", "reflector", "vcc_compact", "removal"]
---

**Decision:** reflect() no longer compacts anything. Deleted src/capture/vcc-bridge.ts (compactWindowLines, compactFileInPlace, compactToParallelFile) and its tests, scripts/backfill_vcc_shrink.py and its test, the VCC_PARALLEL_COMPACT_BYTES trigger and deps.vcc in reflector.ts, and VCC_COMPACT_MODULES_PATH from the daemon spawn env allowlist. The sessions.vcc_shrunk_path column and nexus_search_session's compacted-first read path stay so the 376 existing .vcc-shrunk.jsonl copies remain searchable; nothing writes new ones. eval-arms-sample.mjs lost its VCC arm.

**Alternatives:** (1) Keep compactToParallelFile as the live post-extraction shrink (ADR-20260820190143-a5) - rejected: no measured benefit. (2) Remove the write path only and keep vcc-bridge.ts for scripts - rejected: after the trigger is gone its only caller was the finished eval-arms sample script. (3) Also drop the vcc_shrunk_path column and the compacted-first search - not done; the column is harmless and the read path still serves existing copies.

**Reason:** The extraction-arms eval (.flow/memory-extraction-eval/report.md, 48 windows) found VCC text 52% longer than condensed text, cost Haiku 16 points of useful rate and gave Sonnet nothing, so pre-extraction VCC was already removed. The remaining post-extraction parallel shrink had no measured benefit either: session_search_log has no rows, so nexus_search_session has no logged use of the compacted copies, while each compaction ran a blocking 15s Python spawn in reflect() and left a 200KB+ sibling file per large session.
