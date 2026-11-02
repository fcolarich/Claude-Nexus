---
id: FEAT-20260805151847-68
title: Tunable embedding/text weight for hybrid search fusion
status: cancelled
date: 2026-08-05
links: ["../../LLM_Workflow_Optimization/_documents/proposals/retrieval-rag/PROP-20260804-145938-hybrid-search-weight-tuning-embedding-weight-text-weight.md", "ADR-003"]
tags: ["recall", "needs-research"]
---

Needs research: implementation approach not yet decided — requires evaluating whether nexus's fixed RRF_K=60 fusion (ADR-003) should become a tunable embedding_weight/text_weight ratio instead, and whether that improves recall quality enough to justify the added config surface.

Harvest 2026-10-25 (advisor-tool-batch8): LocalRecall exposes the BM25/vector blend as two env vars (HYBRID_SEARCH_BM25_WEIGHT / HYBRID_SEARCH_VECTOR_WEIGHT, default 0.5/0.5) so recall can be tuned per corpus. Same knob shape. Report: C:/Fran/LLM_Workflow_Optimization/Documents/harvest-knowledge-2026-10-25-182510-advisor-tool-batch8.md
