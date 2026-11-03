---
id: DDR-20261103095138-b0
title: Finding taxonomy: six route kinds, four memory kinds, one decision order
type: ddr
date: 2026-11-03
status: accepted
supersedes: null
tags: ["capture", "routing", "taxonomy", "memory-types"]
---

**Decision:** A finding has exactly one kind. Route kinds (filed to a document, never stored as memory): unity-knowledge (holds in any Unity project; a Recipe if there is worked code, otherwise an 'observed in <project>' best practice), project-rule (how to work in this project; goes to _documents/project-rules.md with a pointer line in CLAUDE.md, one-line critical rules into CLAUDE.md), bug (unfixed bug; per-project tracker via add-bug), feature (deferred or planned), architecture (ADR), design (DDR). Memory kinds: gotcha (insight, tool_quirk or convention memory_type, project scope), preference (preference or correction, global when it applies everywhere), dead-end (failure), tool-quirk (third-party or platform behavior, global). Eight rules are applied in order and the first match wins: already recorded, transient, useful in any Unity project, general knowledge, unfixed bug/feature/decision, project rule, memory only if it will bite again, and when unsure DROP. A fixed bug is closed with update-bug, never filed again. Pointer memories are dropped. A kind and memory_type pair that is not allowed is dropped; a memory_type that is missing or is a kind name takes the kind's default type.

**Alternatives:** Keep the old memory_type list (decision, reference, insight...) and a promotion_target flag (the human discarded most of what it produced). Merge feature and bug into one tracker (rejected: different lifecycles; bugs get open/fixed/wontfix status). Send Unity facts only to Recipes (rejected: most are observations without code). Let the model choose among all kinds without an order (rejected: the order is what makes 'already recorded' and 'transient' win over keeping).

**Reason:** Each kind maps to one home with one writer skill, so a working agent or the archivist never has to guess where something goes, and the extractor prompt, POLICY.md and the inbox folder layout are all rendered from a single table. Dropping when unsure fits the measured outcome: the human discarded 60% of extracted memories and kept 22%, so false keeps cost more than missed items, which a later session re-learns.
