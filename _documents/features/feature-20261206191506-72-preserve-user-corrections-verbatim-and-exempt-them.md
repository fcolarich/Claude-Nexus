---
id: FEAT-20261206191506-72
title: Preserve user corrections verbatim and exempt them from rewrite
status: implemented
date: 2026-12-06
links: ["PROP-20261013-011915", "ADR-20261206195122-65"]
tags: ["capture", "distill", "memory-quality"]
---

Implemented 2026-12-06 (e842e54, migration 29). memories.verbatim (user's own words, <=400 chars per source, injection-guarded) and from_correction flag. The extractor fills verbatim for explicit corrections/preferences; distill, consolidate merge, capture-merge (expand.ts) and cross-project promotion copy it in code (distinct verbatims joined, bounded) and never pass it to the LLM rewrite. renderFull shows it as a 'User said: "..."' line.
