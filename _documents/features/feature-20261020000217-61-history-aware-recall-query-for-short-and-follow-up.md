---
id: FEAT-20261020000217-61
title: History-aware recall query for short and follow-up prompts
status: planned
date: 2026-10-20
links: ["FEAT-20260805151847-8e", "FEAT-20260924220817-24"]
tags: ["recall", "query"]
---

Needs research: short follow-ups ("ok do the second option") are dropped by the min_words gate or embedded with no topic, yet mid-conversation prompts are the common case. Idea: build the recall query from the prompt plus the tail of the previous assistant or user turn (read from transcript_path, no LLM call), use it for the FTS and vector pools, and rerank against the original prompt plus that tail. Not the LLM query rewrite cancelled in FEAT-20260805151847-8e (no reason was recorded for that cancellation, so check ADR-009 first). Risks: prior-turn text can dilute precision; the hook has a 2s deadline so the transcript tail read must be cheap. Evaluate on follow-up-style queries added to the refreshed eval corpus. Source: PROP-20260804-145940 query rewriting; vault clusters Multi-source Retrieval Normalization and Context Injection Noise Filtering.
