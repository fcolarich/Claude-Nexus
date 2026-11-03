---
id: FEAT-20261104001442-d0
title: Distill/expand merge topic-coherence check
status: planned
date: 2026-11-04
links: []
tags: ["distill", "recall-quality", "inbox:ff96bbf1e5ec"]
---

Needs research: reject distill/expand merges whose sources span unrelated topics. Audit found the top 10 memories take 27% of recall events and are multi-topic hub blobs produced by merges. Open: how to measure coherence (embedding spread of the cluster vs a threshold, or a Haiku yes/no) and where in distill.ts to veto, next to the existing low-coverage and claim-level gates (ADR-019, ADR-029).

Filed from capture entry (session 68449c0b-9043-41a2-b4ff-845349767549).
