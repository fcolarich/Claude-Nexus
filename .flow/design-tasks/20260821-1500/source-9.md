# Source 9 — uber-db code/doc search: reindex-hash precedent, memory-level vs claim-level retrieval finding

Source: `mcp__uber-db__search` query "embeddings.ts embedText mxbai reindex content hash memories table" (hybrid, cross-project index)

## Key facts

- **`dist/core/memories.js`** (claude-nexus, compiled from `src/core/memories.ts`): `computeMemoryId(memory_type, body)` = `sha256(`${memory_type}\n${body.trim()}`)`, truncated to 16 hex chars. Described as a "content-addressed id — identical (type, body) collapses to one row." This is an existing hash-of-content mechanism in the codebase, currently used for memory identity/dedup rather than re-embed gating.

- **`test/e2e-reindex-cascade.test.ts`** (uber-db project): has an existing test asserting content-hash-based embedding reuse across files — when file A is reindexed and some of its sections are byte-identical to file B's already-embedded sections, `embedUnindexed()` finds reuse candidates from B's vectors via `content_hash`. This is a working precedent for exactly FEAT-3d's mechanism, just in a sibling project's indexer rather than claude-nexus's `memories` table. Confirms the pattern is proven-in-repo-family, not speculative.

- **`docs/Uber Database SPEC.md` — Embedding Pipeline section**: model `mxbai-embed-large`, 1024-dim, via Ollama; auto-spawn + warmup on cold start; retry once on HTTP 500 (model loading) then degrade to FTS-only; backfill pass `embedUnindexed()` finds chunks with rowid NOT IN `chunks_vec` and embeds them in a loop. This is the same embedding stack Nexus uses (mxbai-embed-large via Ollama) — the uber-db backfill design is a close analog for how FEAT-3d's reindex-skip and FEAT-ae's corpus reindex should be sequenced in claude-nexus's own `embeddings.ts`.

- **`_documents/proposals/retrieval-rag/PROP-20260803-210119-sha256-semantic-cache-incremental-rebuild.md`**: the original proposal behind FEAT-3d. Status: planned, recommendation: Adopt. Notes it's "Implemented in `rag/indexer.py` (v0.7.0) — SHA-256 per-note hashes stored in Milvus; only new/changed notes re-embedded," and states `superseded_by: "C:\Fran\uber-db"` — i.e., uber-db is treated as the reference implementation this proposal was modeled on. **Apply to any Flow phase that re-runs LLM extraction on a corpus** — scope note suggests the pattern may generalize beyond just memories embedding, worth flagging as a TODO/non-goal boundary in the design doc.

- **`llm-workflow-knowledge/scripts/embed_cache.py`**: `content_hash(text) = hashlib.sha256(text.encode("utf-8")).hexdigest()` — a plain full-hex SHA-256 (not truncated), used as an embedding cache key. Differs from claude-nexus's existing `computeMemoryId` (16-hex-char truncation) — worth deciding hash length/format consistency for the new `content_hash` column.

- **`_documents/research/best-prose-embedding-model-20260727-020154-synthesis.md`**: recommends keeping mxbai-embed-large for now; flags that Nexus's memory corpus is small enough that some embedding-model quality deltas may not be noticeable — relevant caveat for how much weight to put on generic MTEB-style benchmark deltas (same caveat class as the Anthropic contextual-retrieval blog figures FEAT-ae already flags).

## Open questions raised

- Should FEAT-3d's `content_hash` reuse the existing `computeMemoryId` scheme (16-hex sha256 of type+body) or introduce a new full-hex column? A separate column is likely cleaner since `computeMemoryId` serves identity/dedup (primary key concerns) while `content_hash` serves a different purpose (change-detection gate) — TODO for design doc to state explicitly which it is and why they aren't merged.
- Does claude-nexus's `embeddings.ts` already have anything resembling uber-db's `embedUnindexed()` backfill-by-missing-vector pattern, or is FEAT-3d/FEAT-ae introducing that concept fresh into claude-nexus? (Needs direct read of `src/core/embeddings.ts`, covered by source-6/7 ingest.)
