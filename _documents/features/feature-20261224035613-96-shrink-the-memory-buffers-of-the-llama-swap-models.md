---
id: FEAT-20261224035613-96
title: Shrink the memory buffers of the llama-swap models
status: planned
date: 2026-12-24
links: []
tags: ["embeddings", "performance", "inbox:c5d1d71ad3d2"]
---

Needs research: llama-swap holds about 10 GB of memory, about 8 GB of it for the bge-reranker-v2-m3 server (`C:\Fran\tools\llama-swap\config.yaml`). Windows ran out of commit memory during recall evals. Reduce the context and batch buffer sizes, then check that recall quality and speed stay the same.

Filed from capture entry (session 13114fca-3ffc-4a40-a284-d87bdf645c71).
