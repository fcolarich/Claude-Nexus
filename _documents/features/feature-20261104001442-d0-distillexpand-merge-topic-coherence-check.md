---
id: FEAT-20261104001442-d0
title: Distill/expand merge topic-coherence check
status: implemented
date: 2026-11-04
links: ["DDR-20261206214835-05"]
tags: ["distill", "recall-quality", "inbox:ff96bbf1e5ec"]
---

Implemented two merge guards in distill.ts and expand.ts. distill.max_body_chars (default 2500, on) refuses to grow an already-large memory: hubs form by chain compounding (top 5 recalled memories: 32-170 leaf sources, 1-3 direct sources), and 56% of hub merge steps had a source over 2500 chars vs 3.7% of ordinary clusters. distill.min_coherence (min pairwise cosine of source vectors) is implemented but off: re-embedded hub merge steps (p50 0.67) are as coherent as ordinary clusters (p50 0.66). Existing hubs are untouched.
