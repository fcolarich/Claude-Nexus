# Hash-based skip of unchanged memories on re-embedding/reindex passes

**Source**: _documents/features/feature-20260805151847-3d-hash-based-skip-of-unchanged-memories-on-re-embedd.md

## Summary

This document describes a planned performance optimization for Nexus memory embeddings. The feature proposes caching embeddings by computing a SHA-256 hash of each memory body's content. This hash would allow bulk operations such as `nexus_reindex` and other large-scale re-embedding passes to skip memories whose content has not changed, rather than re-embedding the entire corpus on every operation. The optimization is categorized as a performance and embeddings feature, with an associated external reference to a semantic cache incremental rebuild proposal in the LLM_Workflow_Optimization project. The feature was proposed on 2026-08-05 and remains in planned status.

## Key facts

- Feature ID: FEAT-20260805151847-3d
- Status as of proposal date: planned
- Mechanism: SHA-256 content hash of memory body
- Target operations: nexus_reindex and similar bulk embedding passes
- Primary benefit: avoids redundant re-embedding of unchanged memories across full-corpus passes
- Related proposal: semantic cache incremental rebuild concept from LLM_Workflow_Optimization

## Open questions

- What is the measured or expected performance improvement?
- How will the content hash be computed, stored, and accessed in the database schema?
- Does the feature handle memory updates and deletions, or only optimize the skip logic?
- What is the fallback behavior if hash computation fails or becomes inconsistent?
- Are there cache invalidation or memory mutation scenarios that could break the skip heuristic?
