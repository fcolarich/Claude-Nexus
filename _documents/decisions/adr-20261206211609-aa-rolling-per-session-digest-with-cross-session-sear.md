---
id: ADR-20261206211609-aa
title: Rolling per-session digest with cross-session search (migration 30); session_messages_fts dropped
type: adr
date: 2026-12-06
status: accepted
supersedes: null
tags: ["sessions", "search", "capture", "migration"]
---

**Decision:** Each session gets a rolling one-paragraph Haiku digest (<=120 words: goal, files/identifiers verbatim, decisions with why, outcome) stored on sessions.digest with its own transcript cursor digest_index, mirrored into session_digest_fts (FTS5 porter) and session_digest_vec (vec0, keyed by sessions.rowid). capture/digest.ts folds only new transcript lines into the previous digest, in 180k-char chunks; same origin gate as capture, injection guard before storing, cursor held on model failure; it also fills sessions.started_at/last_active from transcript timestamps. Written by the capture runner on SessionEnd/PreCompact only, and by `nexus digest` (sweep of idle sessions whose transcript changed since digest_at; also the backfill), which nightly-distill.ps1 runs with --limit 50. core/session-search.ts ranks by RRF over FTS and vector rank (vector neighbours below cosine 0.55 dropped) times a recency boost of 1 + 0.2*exp(-ageDays/60). Exposed as nexus_sessions(query, cwd, limit) on both daemon and degraded paths, and as the dashboard Sessions search. Digests are never memories and never injected. Migration 30 drops session_messages_fts and indexer/session-messages.ts.

**Alternatives:** (1) Store the digest as a memory type: rejected, it violates NEVER_RECORD_RULE and would enter recall injection, decay and governance. (2) Regenerate the digest from the whole transcript each pass: rejected, cost grows with session length and every SessionEnd pays for the whole session again. (3) Reuse sessions.summary: rejected, it is the first user message truncated to 200 chars and session-monitor overwrites it with the pending prompt. (4) Index raw transcript chunks first: deferred to FEAT-20261206193846-8d; digests answer which-session questions far cheaper. (5) Digest on every Stop: rejected, one call per turn would cost more than capture itself. (6) Keep session_messages_fts: dropped, it was rebuilt only at web-server start and covered 1,465 of 25k sessions.

**Reason:** Memories keep final answers but lose the long tail (which session, exact command, why Y was rejected); a dense per-session paragraph recovers that at a fraction of chunk-index cost while staying pull-only. Rolling update keeps per-pass cost bounded; trial on 10 real sessions produced dense, accurate digests with zero failures, and 180k chunks cut the longest session from 25 to 9 Haiku calls. The 0.55 cosine floor came from measured mxbai scores: related sessions >=0.6, unrelated technical queries 0.45-0.50 (only ~6 digests sampled, retune after backfill).
