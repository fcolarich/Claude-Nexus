# Source 8 — Claude Nexus memory search: prior decisions on FEAT-3d / FEAT-ae

Source: `mcp__claude-nexus__nexus_search` query "contextual retrieval embedding context header prepend content hash reindex" (project-scoped, C:\Fran\claude-nexus)

## Key facts

- **[decision, 85% conf] Optimization must precede bulk operations in embedding pipelines**: change-tracking/dedup (FEAT-3d) must land before full corpus reindex (FEAT-ae's step 2). Wrong order wastes a full reindex pass even for unchanged items. This directly confirms the sequencing dependency already stated in both feature docs.

- **[failure, 95% conf] Hash-based change detection must include frontmatter/full raw content, not body only.** Recorded from a prior incremental-reindex implementation (in a sibling project, epub_zettelkasten / uber-db lineage): hashing only the body text misses metadata-only changes (status, priority, other fields), causing reindex to incorrectly skip files that actually changed. **Directly actionable for FEAT-3d**: the `content_hash` must be computed over whatever the embedding path actually encodes — if FEAT-ae's context header (project, memory_type, decay_class, related topic) becomes part of the embedded text, the hash must include those header fields too, or a header-only change (e.g., memory_type reclassification) will be silently skipped on reindex.

- **[decision, 100% conf] Contextual Chunk Prefixes for Improved Retrieval** (from `llm-workflow-knowledge` vault, ATOM-419, audited ~600+ files): recommends generating 50–100 token context summaries at index time (via local Phi-4-mini or Haiku fallback) and prepending them to chunks, citing a 49–67% retrieval-failure reduction. This atom is the same benchmark lineage cited in FEAT-ae's own caveat (Anthropic's blog post) — it is a restatement, not independent validation. It does recommend LLM-generated summaries rather than the simpler structured-field header FEAT-ae proposes (project/memory_type/decay_class/related topic) — a cheaper, deterministic alternative not yet compared head-to-head against LLM-summary prefixes in any source seen so far.

- **[insight, 90% conf, SHARED] Memory retrieval optimization** general finding: match embedding model to domain, longer context windows outperform shorter ones, and **recall selectivity (filtering/ranking) yields larger token savings than per-memory compression** — relevant framing for evaluating whether FEAT-ae's effort is well-targeted relative to other retrieval levers.

## Code precedent found via uber-db search (see source-9.md for full detail)

- A related project (`uber-db`) already implements a content-hash-based embedding-reuse cascade (`test/e2e-reindex-cascade.test.ts`, `embed_cache.py`'s `content_hash()` using `hashlib.sha256`), and `dist/core/memories.js` in claude-nexus itself already has a **content-addressed memory id** (`computeMemoryId` = sha256 of `${memory_type}\n${body.trim()}`, first 16 hex chars) — this is adjacent to but distinct from a re-embedding-skip hash: it's used for memory identity/dedup, not for gating re-embedding. FEAT-3d's `content_hash` column would need to be a separate concern (or could potentially reuse/extend this existing id if scope is widened to include type+body, per the frontmatter-inclusion lesson above).

## Open questions raised

- Should FEAT-3d's `content_hash` be computed over `body` alone, or over the full embedded text (body + FEAT-ae's context header once that ships)? The frontmatter lesson above says the latter, but the two features are sequenced FEAT-3d-first — meaning content_hash's initial scope necessarily predates the header. Does the header get added to the hash input in the FEAT-ae step 2 reindex, or does FEAT-3d ship a hash scheme already anticipating the header?
- Is there an existing `computeMemoryId`-style hash (`dist/core/memories.js`) that FEAT-3d should extend/reuse rather than adding a fully separate `content_hash` column?
