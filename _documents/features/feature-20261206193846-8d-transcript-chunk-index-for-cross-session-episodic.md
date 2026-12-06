---
id: FEAT-20261206193846-8d
title: Transcript chunk index for cross-session episodic search
status: planned
date: 2026-12-06
links: []
tags: ["recall", "sessions", "search", "deferred"]
---

Deferred until session-digest search proves insufficient. Index the compacted parallel transcript files (not raw JSONL) chunked per turn (user prompt + response), FTS5 + vec hybrid, ranked by relevance with recency only as a mild boost. A search returns the matching chunk plus session_id and prev/next chunk ids; nexus_search_session is the drill-down. Pull-only, never auto-injected: transcripts include reverted attempts and superseded decisions, so they back up memories rather than replace them. Also enables memory provenance (memory -> source chunk). Lives in Nexus, not uber-db (code index). Origin gate applies.
