---
id: FEAT-20261206191507-cd
title: Per-query fusion lane weighting by prompt shape
status: planned
date: 2026-12-06
links: ["PROP-20260818-210627", "FEAT-20261019222205-74"]
tags: ["recall", "fusion", "eval"]
---

Classify each recall query cheaply and deterministically: prompts containing code-like identifiers (via identifiers.ts) lean on the FTS and trigram lanes, plain natural-language prompts lean on the vector lane, by scaling each lane's RRF contribution. Different from the cancelled FEAT-029 (one global weight knob): the weighting is decided per query. Keep only if retrieval-eval improves on both identifier and prose queries. Source: PROP-20260818-210627 (Semantic vs fuzzy search routing decision).
