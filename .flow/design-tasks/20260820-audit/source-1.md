# Feature Implementation Plan

**Source**: C:/Fran/claude-nexus/_documents/features/implementation-plan.md

## Summary

The Feature Implementation Plan groups 26 planned features for Claude Nexus into seven area buckets and recommends a sequencing strategy driven by value to active workflows. The plan verdicts that 24 features warrant implementation (KEEP) and 2 should be deferred (DEFER) pending specific conditions, with none recommended for dropping.

The buckets are: Capture/Extraction Tuning (5 features addressing vcc_compact rendering, extraction validation, and prompt tuning); Retrieval & Recall (10 features covering embedding optimization, hybrid search fusion, reranking, and metadata filtering); Memory Lifecycle & Governance (3 features around promotion gating and quality assessment); Capture Identity & Guardrails (2 features for secret redaction and project-slug resolution); Scope & Filtering (2 features for memory partitioning and noise reduction); Local Inference Infra (3 features for model serving and inference efficiency); and Long-term/Exploratory (1 deferred structural memory concept).

The plan recommends a two-wave rollout: first wave addresses confirmed safety and correctness gaps (secret-redaction guard and vcc_compact rendering quality), then second wave improves recall quality. Within each bucket, features tagged as `needs-research` are sequenced with a research spike step first. Critical dependencies are explicitly noted—for example, hash-based skip on re-embedding (FEAT-3d) must ship before the contextual retrieval indexing reindex (FEAT-ae) to avoid re-embedding unchanged memories at full cost. The plan flags that external benchmark figures for contextual retrieval (35% fewer failures, 49% combined with BM25, 67% combined with reranking) come from Anthropic's generic RAG benchmarks, not Nexus-specific measurements, and require Nexus-specific validation before treating those magnitudes as reliable projections.

FEAT-004 (structural/graph memory) is explicitly deferred because the source notes it is "not an active work item" and the current flat SQLite schema with typed fields already supports the needed functionality. FEAT-20260730150718-3e (window-only prompt variant) is deferred contingent on future regression in whole-session or backfill extraction quality.

## Key facts

- 26 planned features total; verdict: 24 KEEP, 2 DEFER, 0 DROP (p. 27)
- Features organized into seven buckets: Capture/Extraction Tuning (5), Retrieval & Recall (10), Memory Lifecycle & Governance (3), Capture Identity & Guardrails (2), Scope & Filtering (2), Local Inference Infra (3), Long-term/Exploratory (1) (p. 15-25)
- FEAT-20260802190757-2d: vcc_compact rendering disabled because a review found real information loss—opaque Bash/PowerShell tool-result citations and small critical results get dropped when not restated in prose (p. 38-39)
- FEAT-20260730150641-ad was validated via experiment on real Flow-structured sessions, recovering ADR/DDR pointers, concurrency bugs, and tool quirks the untuned prompt missed (p. 65-66)
- FEAT-20260805151847-3d (hash-based skip on re-embedding) must ship before FEAT-ae reindex to prevent re-embedding unchanged memories at full cost (p. 103, 117)
- FEAT-20260805151847-ae contextual retrieval figures (35%, 49%, 67%) come from Anthropic's generic RAG benchmarks, not Nexus-specific measurements (p. 115)
- FEAT-20260805151847-ae benchmark caveat: "They are directional evidence only. Nexus-specific validation is required in step 3 before treating those magnitudes as projections." (p. 115)
- FEAT-001 (secret-redaction guard) is a confirmed safety gap with no content-safety filter existing anywhere on the capture path today (p. 257-258)
- FEAT-004 (structural/graph memory) is explicitly deferred; source notes "not an active work item" (p. 352)
- FEAT-20260730150718-3e is explicitly deferred: "Revisit only if the shared-addendum approach is later found to regress whole-session or backfill extraction quality" (p. 87)
- Recommended first wave prioritizes Capture Identity & Guardrails and Capture/Extraction Tuning as correctness blockers before speculative improvements (p. 440-445)
- Recommended second wave focuses on Retrieval & Recall for highest day-to-day workflow impact (p. 447)
- Features tagged `needs-research` receive a scoped research/spike step as the first step in their bucket's sequencing, inline (p. 13)

## Open questions

- What exact criteria should define "rendering quality fixed" for vcc_compact—which loss classes must be eliminated before re-enabling post-extraction shrink? (p. 44)
- What should a maintainable (non-scratch, committed) validation harness for incremental-window extraction look like in terms of fixture format, runner, and assertion strategy? (p. 58)
- Should a non-git project-slug resolution heuristic be implemented (e.g., nearest package.json/.git-sibling) or should the fallback be accepted and documented as an explicit limitation? (p. 273)
- Does tunable embedding_weight/text_weight ratio improve recall quality enough to justify the added config surface compared to the current fixed RRF_K=60? (p. 174)
- Does mxbai-embed-large support reduced output dimension (Matryoshka-style truncation) without meaningful recall-quality loss? (p. 187)
- Which metadata fields would provide meaningful range filtering for improved targeted recall? (p. 199)
- Can aggregated per-turn embeddings detect topic drift and improve recall personalization or governance signals? (p. 211)
- What write convention (dedicated memory_type, tag, or field) is appropriate for tracking already-attempted fixes to prevent re-suggesting them? (p. 302)
- What is the target co-residency configuration for reranker and embedder to run without VRAM contention? (p. 319)
- Which constrained-decoding library options (XGrammar, llguidance, GBNF) are most viable for integrating into the local extraction call path? (p. 343)
