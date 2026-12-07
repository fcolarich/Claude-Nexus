---
id: FEAT-20261116035514-9d
title: Inject archived ADR/DDR/bug/feature records at prompt time
status: implemented
date: 2026-11-16
links: ["ADR-20261207214452-7b", "DDR-20261207214452-23"]
tags: ["recall", "uber-db", "archivist", "inbox:bf53180104e6"]
---

Prompt recall now injects at most one project record (accepted ADR/DDR, open bug, planned feature, unresolved note) from the repo's _documents md files, via a Nexus-owned records index (migration 32, src/core/records.ts) whose FTS candidates share the memories' rerank call. Records need the reranker, use a 0.3 rerank floor, get their own 1200-char slot, and are logged as recall_events source 'archive'. The memory-to-record retire link was dropped: no live memory carries one. Inert in live use until llama-swap (the reranker) is back.
