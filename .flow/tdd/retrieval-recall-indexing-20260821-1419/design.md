# Design — Retrieval & Recall: hash-gated re-embed skip + contextual header indexing

Source: `_documents/features/retrieval-recall-implementation-design.md` (fully designed and approved via `/deep-design`). This file translates that approved design into the TDD pipeline's seven sections — no new content invented.

Features: FEAT-20260805151847-3d (hash-based re-embed skip) and FEAT-20260805151847-ae (contextual retrieval context-header prepend).

---

## Problem

`nexus_reindex` and similar bulk passes unconditionally re-embed every memory, even unchanged ones — costly and wasteful at corpus scale. Separately, Nexus's embedding pipeline sends only the raw memory body to `generateEmbedding()`, discarding available structured context (`project`, `memory_type`, `decay_class`) that could improve recall quality in `recallByQuery`, mirroring Anthropic's contextual retrieval technique. The two are sequenced: FEAT-ae's one-time full-corpus re-embed is only cheap to re-run if FEAT-3d's skip-gate exists first.

## Goals

- Add a reindex-time gate so a bulk re-embed pass skips memories whose embedded input (header + body) has not changed since last embed.
- Prepend a deterministic 3-field context header (`project`, `memory_type`, `decay_class`) to the text sent to both `generateEmbedding()` and FTS5 indexing, without persisting the header into `memories.body` or changing reranker input.
- Ship FEAT-3d before FEAT-ae (confirmed dependency — see Constraints).
- Produce a step-3 evaluation (Recall@5, Recall@10, MRR, 3-way split: embedding-only / FTS5-only / both) that is the sole source of truth for whether FEAT-ae improved Nexus recall — external benchmark figures (Anthropic's 35/49/67%, independent +2.2–2.8pp) are background only, not projections.

## Non-goals

- `related_topic` context-header field — no backing column exists in `memories`; deferred to a future design (tags/memory-links derivation).
- Generalizing the hash-skip pattern beyond the memories embedding gate to other Flow/LLM-extraction phases — separate proposal.
- In-schema embedding versioning or live rollback support — the one-time full-corpus re-embed is backed only by a pre-embed `VACUUM INTO` snapshot, not dual-embedding storage.
- Excluding not-yet-re-embedded rows from `recallByQuery` during the rollout pass — mixed old/new vector state during the pass is accepted as transient, given Nexus's corpus size.

## Constraints

- **Deployment order is fixed**: FEAT-3d (migration 18, `embed_input_hash` column + reindex-skip gate) ships and is verified before FEAT-ae (header prepend, truncation raise, FTS5 change, corpus re-embed) begins. Reversing this order is a cost/performance risk, not a correctness one, but is out of scope to support.
- **Migration version 18** is next after current latest (17 = claims-extraction-cursor, `database.ts:67`). Must follow the existing migration framework: guarded `ALTER TABLE`, idempotent, recorded in `schema_version`.
- **`embed_input_hash` is a new column**, decoupled from the existing identity-scoped `content_hash` (which stays body-only, set once at INSERT, and is not touched by this work).
- **Embedding truncation** (`embeddings.ts:83`, currently `text.slice(0, 1200)`) must be raised to absorb the header on top of the existing body budget; the new limit must be validated against mxbai-embed-large's actual token window before FEAT-ae ships.
- **FTS5 virtual tables are not alterable in-place** — changing `memories_fts`'s indexed content requires a drop/recreate + re-population, or trigger changes, not a simple `ALTER TABLE`. This is a separate, riskier migration shape from the `embed_input_hash` `ALTER TABLE` and must not be assumed to piggyback on migration 18 for free.
- **Reranker input is unaffected** — it must keep receiving raw memory body text, never the context header.
- **No new bulk memories reindex entrypoint exists today** — only atoms have one (`nexus_reindex → runFullIndex`). One must be added or an existing pass extended for memories.

## Proposed Approach

**FEAT-3d (ships first):**

1. Migration 18: add `embed_input_hash TEXT` (nullable — NULL means "not yet computed / needs re-embed") to `memories`, plus its own index (separate from `idx_memories_hash` on `content_hash`).
2. Reindex-skip gate for memories, mirroring the existing atoms pattern (`src/indexer/indexer.ts:117–140`): compute `sha256(contextHeader(row) + row.body)`; if it matches stored `embed_input_hash`, skip (count `unchanged`); if different or NULL, delete the row's `memories_vec` entry and update `embed_input_hash` after the next successful embed. `embedUnindexedMemories()` already re-embeds any row missing from `memories_vec`, so this gate only needs to *drop* stale vectors, not re-embed directly.

**FEAT-ae (ships second, once FEAT-3d is verified):**

1. Add `contextHeader(row)` — a pure function of `row.project`, `row.memory_type`, `row.decay_class` — computed at embed/reindex time, never persisted.
2. At memory embed call sites, pass `contextHeader(row) + "\n\n" + row.body` to `generateEmbedding()` instead of `row.body` alone.
3. Raise the 1200-char truncation limit to cover header + body.
4. Extend `src/core/search.ts`'s FTS5 indexing so the same header is included in `memories_fts`-indexed text (full parity with Anthropic's Contextual BM25) — exact trigger/table change (in-place vs. drop+recreate) is a Key Question below.
5. Add/extend a bulk re-embed entrypoint for memories (none exists today) to run the one-time full-corpus re-embed.
6. Snapshot the DB via `VACUUM INTO` immediately before the corpus re-embed (matching `purge-origin.mjs`'s existing backup convention). Rollback = restore from snapshot; no live/in-schema rollback.
7. Accept transient mixed-vector state during the pass (old body-only + new header+body vectors coexist in `memories_vec`) — no query-time filtering, no maintenance-mode gate on `recallByQuery`.

## Key Questions

- Exact context-header template string: field order, delimiter between fields, delimiter between header and body (e.g. `"project: {project} | type: {memory_type} | decay: {decay_class}\n\n"` is illustrative only, not decided).
- What is the raised truncation limit, concretely, and does it fit mxbai-embed-large's actual token window? Needs re-validation before FEAT-ae ships, not assumed from the header's typical length.
- Exact FTS5 change in `search.ts`: which trigger(s) update `memories_fts`, and whether the table can be altered in-place or needs drop+recreate+re-population — this determines whether it ships inside migration 18 or needs its own migration step.
- Batch size and rate-limiting strategy for the one-time full-corpus re-embed pass against Ollama, and what degradation window during the pass is acceptable.
- Where does the labeled eval corpus (~20–30 queries) get built/stored, and is the corpus size sufficient for the 3-way split (embedding-only / FTS5-only / both), or does it need to grow if per-condition results are too noisy to interpret?

## Success Criteria

- Migration 18 applies idempotently; `embed_input_hash` populated for all memories after a reindex pass; a `decay_class` update alone (no body change) is correctly detected as requiring re-embed on the next pass.
- A bulk reindex pass over an unchanged corpus reports all memories as `unchanged` (zero re-embeds); a pass after a header-affecting field change or body edit re-embeds only the affected rows.
- Reranker input verified unchanged (still raw body, no header) via test/inspection.
- Pre-embed `VACUUM INTO` snapshot exists and is restorable before the one-time corpus re-embed runs.
- Step 3 eval (Recall@5, Recall@10, MRR; 3-way split) is run against the pre-change baseline; **ship only if results are neutral-or-better on all measured metrics** — no numeric minimum improvement delta required.
