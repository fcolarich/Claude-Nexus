---
id: FEAT-20261116035514-9d
title: Inject archived ADR/DDR/bug/feature records at prompt time
status: planned
date: 2026-11-16
links: []
tags: ["recall", "uber-db", "archivist", "inbox:bf53180104e6"]
---

Needs research: the archivist now files decisions and failures into repo records indexed by uber-db, but prompt-time injection only searches Nexus memories, so those records are never surfaced. Proposal: search the project's records in uber-db at prompt time, inject the top 1-2 with their id, log them as a new recall_events source 'archive', and link memories to records so a superseded or fixed record retires its linked memories.

Filed from capture entry (session ca54e61a-9c1f-4b40-9c69-2045e8f36209).
