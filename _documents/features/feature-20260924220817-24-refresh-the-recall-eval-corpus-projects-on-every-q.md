---
id: FEAT-20260924220817-24
title: Refresh the recall eval corpus (projects on every query, re-check gold labels)
status: implemented
date: 2026-09-24
links: ["ADR-20260924211643-ba"]
tags: ["eval", "recall"]
---

scripts/recall-eval-corpus.jsonl no longer reflects real prompts. 17 of its queries (global and context-discriminating strata) have no project, which never happens for a real prompt, so 40 of 112 gold ids were out of scope by construction. Gold labels also look loose: the bge reranker scores a quarter of gold memories under 0.05. After 2026-09-24, 10 of 50 rows were already unusable because distill superseded or deleted their gold ids (resolveCorpus now follows superseded_by). Refresh: give every query a project, re-verify each gold id against the live memory body, and add identifier-style queries so the trigram fallback path is measured. Prerequisite for judging FEAT-002 fairly.

**Note (2026-12-12):** Health check: the corpus has decayed (104 rows, 74 still usable; 170 gold ids gone, 151 followed via supersession, 30 dropped). refresh-eval-corpus.mjs now also samples a follow-up stratum (25 short follow-up prompts) and stores the tail of the previous assistant message as `context` on each row, for FEAT-051; a broken regex in project-id parsing is fixed. Re-run is blocked: llama-swap.exe is missing from C:/Fran/tools/llama-swap.

**Note (2026-12-23):** Corpus rebuilt on the restored embedder: 117 rows (70 prompt, 25 follow-up, 14 identifier, 8 identifier-partial). The previous assistant message of each follow-up goes to git-ignored .flow/recall-eval-context.json, not the corpus, because the repo is public. recall-eval.mjs leaves follow-ups out; its scores are not comparable with runs on the older corpus.
