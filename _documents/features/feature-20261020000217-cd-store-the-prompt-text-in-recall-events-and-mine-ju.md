---
id: FEAT-20261020000217-cd
title: Store the prompt text in recall_events and mine judged events into eval cases
status: implemented
date: 2026-10-20
links: ["FEAT-20260924220817-24", "ADR-20261206214835-cf"]
tags: ["recall", "ledger", "eval"]
---

recall_events records memory_id, rank, score and helped but not the query. Adding the prompt (redacted with src/capture/secrets.ts and truncated to about 300 characters) makes every judged event a labelled (query, memory, helped) example for threshold and reranker tuning, keeping the eval corpus fresh. Needs a migration for the new column (database.ts currently holds uncommitted work) and a privacy decision about storing prompts in nexus.db. helped=0 is a weak negative label. Source: vault atom Memory Outcome Tracking.
