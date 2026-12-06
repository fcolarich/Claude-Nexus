---
id: FEAT-20261206193846-e5
title: Cross-session search over per-session digests
status: planned
date: 2026-12-06
links: []
tags: ["recall", "sessions", "search"]
---

Write a one-paragraph digest per session (what was worked on, decisions, outcome) after capture finishes, store it in a new sessions column (sessions.summary is only the first user message, truncated to 200 chars, and session-monitor overwrites it with the pending prompt), embed it with mxbai and index it in FTS5. A new pull-only MCP tool searches digests across sessions (hybrid relevance first, mild recency boost) and returns session id, date, project, digest and transcript path; nexus_search_session stays the drill-down into one session. Answers 'which session was it / when did we discuss X' cheaply. Digests are never injected and never stored as memories (NEVER_RECORD_RULE). Same origin gate as capture. Step 1 before the transcript chunk index.
