---
id: ADR-20261206195122-65
title: Migration 29: memories.stale_after, verbatim and from_correction; merges copy them in code
type: adr
date: 2026-12-06
status: accepted
supersedes: null
tags: ["schema", "migration", "recall", "distill", "consolidate", "corrections"]
---

**Decision:** Migration 29 adds three nullable/defaulted columns to memories: stale_after TEXT (ISO end date), verbatim TEXT (the user's own words behind a correction or preference) and from_correction INTEGER 0/1. Recall (prompt-time and bulk) excludes rows whose stale_after has passed; an unparseable stored value stays live. Every merge path (distill, consolidate merge, capture-merge in expand.ts, cross-project promotion) copies these fields in code: distinct verbatims joined and bounded, from_correction OR-ed, earliest stale_after kept. The LLM rewrite never sees or rewrites verbatim.

**Alternatives:** Encode expiry through decay_class (only relative decay, cannot express a hard end date). Keep corrections only as paraphrased body text (drifts under repeated distill rewrites). Exempt correction-sourced memories from merging entirely (leaves duplicates live). A separate corrections table (extra join on every recall for one optional line).

**Reason:** Corrections are the highest-value memories and the most damaged by paraphrase drift; copying the user's words outside the model keeps them exact, the same way identifiers survive merges (ADR-024..026). Time-bound facts (version pins, temporary workarounds) need a hard cutoff that relative decay cannot give. A bad date must never silently expire a memory, so unparseable values are dropped at write and treated as live at read.
