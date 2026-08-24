# Wire local-reranker cross-encoder into recallByQuery's prompt-driven recall

**Source**: _documents/decisions/adr-012-wire-local-reranker-cross-encoder-into-recallbyque.md

## Summary

The ADR documents a decision to wire an existing local-reranker daemon into Nexus's recallByQuery recall pipeline. The daemon was originally built with bge-reranker-v2-m3 but switched to jina-reranker-v2-base-multilingual after the former was dropped by fastembed. A new src/core/reranker.ts client will mirror embeddings.ts's contract with two main functions: rerank(query, documents, threshold) returns scored results or null on failure, and ensureRerankerRunning() auto-spawns the daemon via python server.py --http if not responding to a health check. In recallByQuery, KNN candidates are collected pre-floor, reranked, and floored on rerank score when the reranker is enabled with at least 2 candidates. Any reranker failure—disabled daemon, timeout, bad response—falls back to the original cosine-floor ranking unchanged, preventing recall regression. The daemon was fixed to sigmoid-normalize cross-encoder scores since raw logits from the new model are unbounded and mostly negative, which would otherwise silence results. The same daemon is wired into a forked claude-context MCP server's search handlers. The reranker was built in a May 2026 sprint but never connected to any retrieval pipeline until now; recall.ts had been cosine-only. A previous PostToolUse hook pattern that nudged agents to manually call a separate rerank tool was silently removed from settings.json, making manual invocation unreliable. Cross-encoders capture conceptually-relevant matches with no keyword/embedding overlap that cosine similarity misses and demote near-duplicate phrasing that cosine over-ranks. The decision closes a gap from Nexus's Phase 2 Gaps Spec and delivers ~40% RAG context reduction for the UserPromptSubmit hot path.

## Key facts

- The reranker daemon was originally built with bge-reranker-v2-m3 but switched to jina-reranker-v2-base-multilingual after fastembed dropped the former from its TextCrossEncoder registry
- A new src/core/reranker.ts client will mirror embeddings.ts's contract
- rerank(query, documents, threshold) returns scored results or null on failure
- ensureRerankerRunning() auto-spawns the daemon with `python server.py --http` on first use if it is not responding to a health check
- In recallByQuery, KNN candidates are collected pre-floor, reranked, and floored on rerank score when enabled with at least 2 candidates
- Any reranker failure falls back to the original cosine-floor path completely unchanged
- The daemon was fixed to sigmoid-normalize cross-encoder scores before applying the threshold, since raw logits from the new model are unbounded and mostly negative
- The reranker daemon is also wired into a forked claude-context MCP server's search_code/search_unity_knowledge handler using the same HTTP endpoint
- The reranker was built independently in a May 2026 sprint but investigation confirmed it was never connected to any retrieval pipeline in the codebase
- recall.ts has always been cosine-only before this decision
- A previous hook-nudge pattern relied on PostToolUse hooks to remind agents to manually call a separate rerank MCP tool, but that hook was silently removed from settings.json
- Cross-encoders catch conceptually-relevant matches with no keyword/embedding overlap that cosine similarity misses
- Cross-encoders demote near-duplicate phrasing that cosine over-ranks
- The decision was motivated partly by Nexus's Phase 2 Gaps Spec, which listed a cross-encoder rerank pass as an unbuilt, low-priority optional item without realizing a working local-reranker already existed
- The solution is expected to deliver ~40% RAG context reduction for the UserPromptSubmit hot path, which is the retrieval path most sensitive to injected-context bloat

## Open questions

- What is the performance latency impact of running the reranker on every recallByQuery call?
- How is the rerank threshold value tuned or selected per query type or memory type?
- How is sync maintained between the Nexus reranker integration and the separate claude-context MCP server integration?
- What specific benchmarks or metrics validate the claimed ~40% RAG context reduction?
- Are there version or deployment requirements for the jina-reranker-v2-base-multilingual model?
- How does the "pre-floor" collection of KNN candidates work mechanically?
