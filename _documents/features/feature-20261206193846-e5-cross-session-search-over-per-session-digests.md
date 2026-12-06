---
id: FEAT-20261206193846-e5
title: Cross-session search over per-session digests
status: implemented
date: 2026-12-06
links: ["ADR-20261206211609-aa"]
tags: ["recall", "sessions", "search"]
---

Shipped in 80eb45b (ADR-20261206211609-aa). Each session gets a rolling one-paragraph Haiku digest (goal, files and identifiers, decisions with why, outcome) on sessions.digest with its own cursor digest_index, indexed in session_digest_fts and session_digest_vec. Written on SessionEnd/PreCompact by the capture runner and by the `nexus digest` sweep (also the backfill; nightly-distill.ps1 runs 50 a night). Searched with nexus_sessions(query, cwd, limit): RRF over FTS and vector rank, cosine floor 0.55, mild recency boost; returns session id, date, project, digest and transcript path, and nexus_search_session is the drill-down. The dashboard Sessions search uses it too; the old session_messages_fts is dropped. Pull-only, never stored as memories. Open: the backfill of about 536 sessions captured since 2026-09 (10 done in the trial), and retuning the 0.55 floor once more digests exist.
