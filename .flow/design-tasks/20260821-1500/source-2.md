# Contextual retrieval indexing: prepend context header before embedding memory bodies

**Source**: _documents/features/feature-20260805151847-ae-contextual-retrieval-indexing-prepend-context-head.md

## Summary

This feature proposes prepending a short context header to each memory body before embedding it. The header includes project, memory type, decay class, and related topic information. The technique mirrors Anthropic's contextual retrieval approach. Research cited in the document shows that contextual prepending alone reduces retrieval failures by 35%. Combined with BM25 ranking, the improvement reaches 49%; combined with reranking, it reaches 67%. The document notes that Nexus already implements BM25+RRF (FEAT-009) and reranking (ADR-012), so this feature focuses on the missing context-prepend step as a complementary optimization for memory retrieval quality.

## Key facts

- The feature prepends a short context header (containing project, memory_type, decay_class, related topic) to memory bodies before embedding
- The approach mirrors Anthropic's contextual retrieval technique
- Contextual prepending alone shows 35% fewer retrieval failures (per cited results)
- Combined with BM25, the improvement reaches 49%
- Combined with reranking, the improvement reaches 67%
- Nexus already has BM25+RRF (FEAT-009) and reranking (ADR-012) implemented
- This feature addresses the missing context-prepend step

## Open questions

- What specific format or length should the context header follow?
- How is "decay_class" determined and what values does it take?
- What constitutes "related topic" and how is it selected for inclusion?
- What is the baseline retrieval failure rate against which the 35% reduction is measured?
