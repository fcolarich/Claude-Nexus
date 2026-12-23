---
id: FEAT-20261020000217-61
title: History-aware recall query for short and follow-up prompts
status: implemented
date: 2026-10-20
links: ["FEAT-20260805151847-8e", "FEAT-20260924220817-24"]
tags: ["recall", "query"]
---

Needs research: short follow-ups ("ok do the second option") are dropped by the min_words gate or embedded with no topic, yet mid-conversation prompts are the common case. Idea: build the recall query from the prompt plus the tail of the previous assistant or user turn (read from transcript_path, no LLM call), use it for the FTS and vector pools, and rerank against the original prompt plus that tail. Not the LLM query rewrite cancelled in FEAT-20260805151847-8e (no reason was recorded for that cancellation, so check ADR-009 first). Risks: prior-turn text can dilute precision; the hook has a 2s deadline so the transcript tail read must be cheap. Evaluate on follow-up-style queries added to the refreshed eval corpus. Source: PROP-20260804-145940 query rewriting; vault clusters Multi-source Retrieval Normalization and Context Injection Noise Filtering.

**Note (2026-12-23):** Implemented for prompts under recall.min_words with at least 2 words: the last recall.follow_up_context_chars (200) of the previous assistant message widen the candidate search, while reranking uses the prompt alone. Reranking against the context as well, or 600 characters, scored worse; normal prompts are unchanged because context lowered their hit rate slightly. On 93 unfiltered follow-ups (scripts/follow-up-eval.mjs): 26 got an injection, 49 memories, 67% relevant, against 81% (13 of 16) for normal prompts. Many hits are commit and push rules.
