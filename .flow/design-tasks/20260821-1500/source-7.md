# Source 7 — Anthropic "Introducing Contextual Retrieval" (news post)

Source: [Anthropic — Introducing Contextual Retrieval](https://www.anthropic.com/news/contextual-retrieval) (fetched via cached ContentStore, doc_id a9cde9583a70d78bbcc32c7ed0a89ef9c66cd522)

## Key facts

- **The technique**: "Contextual Retrieval" = two sub-techniques used together — **Contextual Embeddings** (prepend chunk-specific explanatory context to each chunk before embedding) and **Contextual BM25** (same prepended context also used when building the BM25/lexical index). Example given: `original_chunk = "The company's revenue grew by 3% over the previous quarter."` becomes `contextualized_chunk = "This chunk is from an SEC filing on ACME corp's performance in Q2 2023; the previous quarter's revenue was $314 million. The company's revenue grew by 3% over the previous quarter."` — i.e., the context is a **short natural-language summary situating the chunk within its parent document**, not a set of structured metadata fields.

- **Exact benchmark figures** (metric: 1 − recall@20, i.e. percentage of relevant chunks that fail to be retrieved in the top 20, baseline failure rate 5.7%):
  - Contextual Embeddings alone: **35% reduction** in retrieval failure rate (5.7% → 3.7%)
  - Contextual Embeddings + Contextual BM25: **49% reduction** (5.7% → 2.9%)
  - Contextual Embeddings + Contextual BM25 + reranking: **67% reduction** (5.7% → 1.9%)
  - These are the exact figures FEAT-ae's caveat cites — confirmed accurate, not misquoted.

- **Benchmark setup**: evaluated across "various knowledge domains" (the post mentions codebases, fiction, arXiv papers, science papers as example domains used in Anthropic's own cookbook, though the precise dataset composition isn't fully detailed in this post — full breakdown is in a separate linked appendix PDF, not fetched here). Retrieval measured at top-20 chunks; reranking pipeline used top-150 initial candidates → rerank → top-20 passed to model.

- **"All these benefits stack"**: contextual embeddings + contextual BM25 + reranking + passing more chunks (top-20 vs top-10/5) all compound.

- **Implementation considerations explicitly flagged by Anthropic itself**:
  1. **Chunk boundaries** — chunk size, chunk boundary, and chunk overlap affect retrieval performance. (Relevant caveat for FEAT-ae: Nexus memories aren't "chunked" from a larger document at all — each memory is already a complete, bounded unit. This changes what "chunk boundary" tuning even means in Nexus's context.)
  2. **Embedding model matters** — contextual retrieval improves performance across all embedding models tested, but some benefit more than others; Gemini and Voyage embeddings were found "particularly effective." **mxbai-embed-large (Nexus's model) was not one of the embedding providers tested** — this is a direct gap the FEAT-ae caveat already flags, now confirmed: no data point exists for Nexus's actual embedding model.
  3. Custom contextualizer prompts (cut off in the fetched excerpt, but implies the LLM-prompt used to generate the context string can be tuned/customized per domain).

- **Underlying problem being solved**: "traditional RAG solutions remove context when encoding information" because chunks are extracted from larger documents — the technique exists to recover context that chunking destroys. **This is the core mismatch with Nexus's use case flagged in source-10.md**: Nexus memories are not chunks extracted from a larger document; they're already atomic, typed, self-contained records. The problem Contextual Retrieval solves (context lost via document chunking) may not exist in the same form for Nexus memories, which could mean the technique transfers only partially, or transfers via a different mechanism (disambiguating semantically similar memories from each other, rather than recovering lost parent-document context).

## Open questions raised

- Should the design doc explicitly state that FEAT-ae's context header (project/memory_type/decay_class/related topic — structured fields) is a different implementation of "context prepending" than Anthropic's approach (LLM-generated natural-language summary of the chunk's place in its source document)? They share the mechanism (prepend text before embedding) but not the content-generation method or the underlying failure mode being addressed.
- Anthropic also implements **Contextual BM25** (context-aware lexical index), not just contextual embeddings. Nexus already has FTS5 BM25 (ADR-003) — does FEAT-ae's scope include adding the context header to the FTS5-indexed text too, or is it embedding-only? This isn't addressed in FEAT-ae's steps (which say "Modify embedding path in embeddings.ts") — worth flagging as a scope TODO.
