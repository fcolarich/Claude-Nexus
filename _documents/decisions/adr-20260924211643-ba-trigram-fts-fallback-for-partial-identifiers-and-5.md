---
id: ADR-20260924211643-ba
title: Trigram FTS fallback for partial identifiers and 5x title weight in memories_fts ranking
type: adr
date: 2026-09-24
status: accepted
supersedes: null
tags: ["recall", "fts5", "search", "migration"]
---

**Decision:** Migration 24 adds memories_tri: an FTS5 trigram table (contentless, contentless_delete=1) over title+body of non-superseded memories, kept in sync by memories_tri_ai/ad/au triggers (11.4 MB, 444 ms build on the live DB). search.ts trigramFallbackQuery sends only code-like query tokens (camelCase, snake_case, dotted/pathed, letters+digits; max 8) that have zero porter hits to memories_tri. Its hits join RRF as a third list in recallByQuery and searchMemories (nexus_search) and bypass the cosine floor like FTS hits. All memories_fts ranking uses bm25(memories_fts, 5, 1, 1, 1) (MEMORIES_FTS_RANK) instead of rank.

**Alternatives:** Send every query token to the trigram index (natural-language fused R@5 dropped 0.522 -> 0.493). Send all code-like tokens, not just porter misses (still noisy on natural-language queries). Full contentful trigram copy over all rows including superseded (~68 MB). Trigram over the identifiers column only (identifiers.ts misses lowercase-start camelCase names). Other title weights (3x, 10x) and tag/context weights measured within noise of 5x.

**Reason:** Porter unicode61 cannot match inside identifiers (sanitizeFts5 never hits sanitizeFts5Query), and titles are dense Haiku summaries with no column weight. Measured on a live-DB snapshot: partial-identifier MRR 0.533 -> 0.867 (117 synthetic queries), exact-identifier queries unchanged or slightly up, natural-language fused R@10 0.661 -> 0.679 on 40 eval queries, under 1 ms added per prompt. Consequences: +11 MB; trigram-only nexus_search hits have empty snippets (contentless table has no snippet()); scripts/recall-eval.mjs does not exercise the trigram path.
