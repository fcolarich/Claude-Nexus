# Source 11 — Orchestrator code verification (resolves several gap-report open questions)

Source: direct reads of `src/core/recall.ts`, `src/core/database.ts`, `src/core/memories.ts`, `src/core/embeddings.ts`, `src/indexer/indexer.ts`, `src/mcp/server.ts` on this branch, done to verify factual claims before asking the user judgment questions that code already answers.

## Resolves gap-report q-002 (inconsistency check): BM25+RRF+reranking ARE live in the recall path today

`recallByQuery` (`src/core/recall.ts:180-333`) does exactly what FEAT-ae assumes: collects an FTS5 candidate list and a vector-KNN candidate list, fuses them via `rrfFuse([ftsRowids, vecRowids])` (line 260), then reranks the fused pool with a cross-encoder (`reranker.ts`, wired per ADR-012), falling back to RRF order if the reranker is disabled/fails. ADR-012's own summary phrase "recall.ts has always been cosine-only" describes the *pre-ADR-012* state (before reranking was wired in) — it does not describe current `recall.ts`, which already has FTS5+RRF fusion (apparently added in a change not captured by any of the 4 ADRs/1 DDR sourced so far, but verified directly in the live file). **The gap-analyst's flagged inconsistency is not live: FEAT-ae's premise holds for the current codebase.** The 35/49/67% figures remain Anthropic's own benchmark numbers, not Nexus-proven ones (per FEAT-ae's own caveat) — but the *architectural precondition* for the 49%/67% "combined with BM25/reranking" figures to even be relevant to Nexus (i.e., that BM25 and reranking already sit in front of embeddings in the pipeline) is true today.

## Resolves gap-report q-004: `content_hash` column already exists — on both `atoms` and `memories`

`database.ts:467` — the `memories` table already has `content_hash TEXT NOT NULL`, indexed at `idx_memories_hash` (line 514). `memories.ts:38-39` computes it as `sha256(body.trim())` (hex, full length) and sets it **once, at INSERT** (`memories.ts:98`); there is no code path that recomputes or compares it afterward for memories. FEAT-3d's step 1 ("Add a content_hash column... migration") is **already done** — no new migration is needed to create the column. What's actually missing is the *consumer* of that column: a reindex-time compare-and-skip (see next finding).

**Important scoping detail**: `content_hash` for memories currently hashes **body only**, not `memory_type` (unlike the separate `computeMemoryId(memory_type, body)` used for the row's content-addressed id). Memories are effectively immutable/content-addressed — `insertMemory` uses `INSERT OR IGNORE` keyed by `id = computeMemoryId(...)`, so a body edit produces a new row (new id), not an in-place update of an existing row's `content_hash`. There is currently no code path that mutates an existing memory's `body` and leaves its `id`/`content_hash` stale — consolidate/distill create new rows rather than mutating bodies in place (per source-6.md's migration-cursor findings). This matters directly for FEAT-ae: once a context header (project/memory_type/decay_class/related topic) is prepended before embedding, the **embedded text** no longer equals `body`, so `content_hash` (body-only) cannot by itself detect "the embedded input changed" if a header field changes later without the body changing (e.g., a `decay_class` reclassification via `UPDATE memories SET decay_class = ...`, which is a real, separate code path elsewhere in the system per the CLAUDE.md decay-class conventions).

## Resolves gap-report q-006/q-011 in part: the atoms-table reindex-skip pattern already exists and is the direct precedent to mirror

`src/indexer/indexer.ts:117-140` implements the **exact** mechanism FEAT-3d wants, but for `atoms`, not `memories`:

```ts
const existing = stmts.getAtomBySourceAndIndex.get(filePath, id);
if (existing && existing.content_hash === atom.content_hash) {
  // ... counts as `unchanged`, skipped
} else {
  // ... content_hash changed — drop the stale vector so embedUnindexed re-embeds it.
}
```

`nexus_reindex` (`src/mcp/server.ts:602-616`) calls `runFullIndex(db)`, which reports `atomsCreated / atomsUpdated / atomsUnchanged` — this tool reindexes **atoms** (file-backed knowledge — agents, skills, ADRs, etc.), not the `memories` table. There is currently **no bulk reindex/re-embed entrypoint for memories at all** in the codebase surveyed — `embedUnindexedMemories()` (`memories.ts:220`) only backfills memories with a *missing* vector row (`rowid NOT IN memories_vec`); nothing currently drops a memory's vector row when its content changes, because (per above) memory bodies don't change in place today. **This means FEAT-3d's real scope, given current code, is: (a) decide whether the existing body-only `content_hash` is reused or a new hash covers embedded-input-scope (header+body), and (b) add the missing "compare hash → drop stale vector → let embedUnindexedMemories re-embed" gate for memories, mirroring `indexer.ts`'s atoms pattern — since that gate does not exist yet for memories.**

## Resolves gap-report q-007: the 1200-char truncation is real and will collide with header prepending

`embeddings.ts:83` — `generateEmbedding` truncates the text sent to Ollama to `text.slice(0, 1200)` characters, unconditionally, before the API call. There is no reserved budget for a prepended header — if FEAT-ae's context header (e.g., `"project: claude-nexus | type: decision | decay: durable | topic: retrieval\n\n"`) is simply string-concatenated in front of the body before this call, it eats into the same 1200-char budget and will silently truncate more of the memory body than before, disproportionately affecting long memories. This is a genuine design decision (see judgment questions below), not just a fact to record.

## Resolves gap-report q-005: next migration version number

Latest migration is version 17 (`claims-extraction-cursor`, `database.ts:67`); `LATEST_SCHEMA_VERSION` is derived from the array, so a new migration (if one ends up being needed at all, see content_hash finding above) would be version 18.

## Remaining genuinely open judgment questions (not resolvable by reading code)

1. Does FEAT-3d reuse the existing body-only `content_hash`, or introduce a second hash column (e.g. `embed_input_hash`) scoped to whatever text is actually sent to the embedder (header + body, once FEAT-ae ships)? The two have different invalidation triggers (body edit vs. header-field edit) and reusing one column conflates them.
2. Exact context header template/format (field order, delimiter, always-populated vs. optional fields) — genuinely unspecified in FEAT-ae's doc.
3. How to handle the 1200-char truncation collision — reserve a fixed budget for the header and truncate body to `1200 - len(header)`, or raise the overall limit, or truncate the header itself if long?
4. Whether the "related topic" header field (per FEAT-ae's field list) has a concrete source in the current schema, or needs to be computed/derived (e.g., from tags, or a memory-to-memory link) — no field named `related_topic` was found in the `memories` table schema; needs a mapping decision.
5. Rollout mechanics: one-time full corpus re-embed after header format ships — batch size/rate limiting against Ollama, downtime tolerance, and whether old embeddings are kept as a rollback fallback (`memories_vec` is a single live table with no versioning found in the schema so far).
6. Whether the header also needs to be added to the FTS5-indexed text (mirroring Anthropic's "Contextual BM25," not just "Contextual Embeddings") or is embedding-only scope, per source-7.md's open question.
7. Evaluation plan (step 3) specifics: does a labeled Nexus query/expected-memory eval set already exist anywhere in the repo, or must one be built from scratch, and what metric/threshold gates ship-or-not.
