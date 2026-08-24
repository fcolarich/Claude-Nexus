# Corpus expansion v2.1: hybrid BM25 + dense auto-linking via RRF

**Source**: _documents/decisions/adr-003-corpus-expansion-v21-hybrid-bm25-dense-auto-linkin.md

## Summary

This ADR describes the hybrid retrieval approach used by Nexus's auto-linking system (`linkAtom` / `linkMemory` functions in `src/core/links.ts`). When new atoms or memories are embedded, the system runs a two-stage retrieval:

1. **Dense retrieval**: KNN search over `atoms_vec` / `memories_vec` embedding tables, returning TOP_K=12 results.
2. **Keyword retrieval**: In-memory BM25 text search using wink-bm25-text-search library.
3. **Fusion**: Results from both paths are merged via Reciprocal Rank Fusion (RRF, K=60 parameter).

Results are categorized by cosine similarity: above 0.86 get `duplicates` links; between 0.70–0.86 get `related` links. Links are bidirectional (stored as two rows in `atom_links` / `memory_links`). A `linked_at` skip guard prevents re-linking when the entity's linked_at timestamp predates its updated_at. For batch operations (`embedUnindexed`), a single BM25 corpus is built once and reused across all linking calls to avoid quadratic rebuilds. Project-level documents (`.md` files from session working directories) are indexed alongside system atoms as of migration 6.

The ADR notes that BM25 corpus construction happens in-memory per call and is never persisted. The hybrid approach combines semantic similarity (dense) with keyword exactness (BM25), capturing both keyword-identical short configs and semantically similar content.

## Key facts

- Dense retrieval returns TOP_K=12 results from embedding vectors before RRF merging.
- Reciprocal Rank Fusion uses K=60 parameter for combining dense and BM25 results.
- Cosine similarity threshold of 0.86 triggers `duplicates` links; 0.70–0.86 triggers `related` links.
- BM25 corpus is built in-memory per call and never persisted to disk.
- For batch operations, a single BM25 corpus is constructed once and passed to all `linkAtom` calls.
- Links are bidirectional—two rows created in `atom_links` / `memory_links` per match.
- `linked_at` skip guard prevents re-linking when `linked_at > updated_at`.
- wink-bm25-text-search is used for BM25 indexing (pure JavaScript, no native dependencies).
- Project document atoms (`.md` files from `sessions.cwd` paths) are indexed as of migration 6.

## Open questions

- What experimentation or analysis determined K=60 for RRF, and how sensitive is linking quality to this parameter?
- How were the cosine similarity thresholds (0.86 and 0.70) validated, and what precision/recall tradeoffs do they represent?
- Why does the BM25 corpus need to be rebuilt per-call rather than persisted and updated incrementally?
- How does performance scale with corpus size when BM25 corpus is rebuilt on every call?
