---
id: FEAT-20261206191506-72
title: Preserve user corrections verbatim and exempt them from rewrite
status: planned
date: 2026-12-06
links: ["PROP-20261013-011915"]
tags: ["capture", "distill", "memory-quality"]
---

When the extractor captures a memory from an explicit user correction or preference ('no, use X'), store the user's own wording verbatim alongside the paraphrase, flag the memory as correction-sourced, and have distill/consolidate keep that verbatim text through merges instead of LLM-rewriting it. Corrections are the highest-value memories and the ones most damaged by paraphrase drift. Source: PROP-20261013-011915 (Memory write: user corrections preserved verbatim).
