---
id: FEAT-20261104102644-40
title: Parallelize consolidation gate calls with a shared-memory guard
status: planned
date: 2026-11-04
links: []
tags: ["consolidate", "performance", "inbox:5c4ad3e44eaa"]
---

Parallel confirmation-gate calls would speed consolidation about 4-8x, but two pairs sharing a memory cannot run concurrently: one would be superseded twice and invalidate the other's merge. Needs guard logic on shared-memory access (e.g. serialize pairs that share a memory id). Needs research: pick a scheduling approach.

Filed from backlog entry.
