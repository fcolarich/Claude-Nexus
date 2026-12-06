---
id: FEAT-20261104102644-40
title: Parallelize consolidation gate calls with a shared-memory guard
status: implemented
date: 2026-11-04
links: []
tags: ["consolidate", "performance", "inbox:5c4ad3e44eaa"]
---

Implemented in 44c5e12 (perf(consolidate): confirm duplicate pairs 4 at a time). consolidateMemories runs CONFIRM_CONCURRENCY=4 confirmation-gate workers; a busy set reserves both memory ids of a pair with no await between lookup and reservation, so two pairs sharing a memory never run concurrently (src/core/consolidate.ts).
