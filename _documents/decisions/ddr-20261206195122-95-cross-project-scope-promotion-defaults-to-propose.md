---
id: DDR-20261206195122-95
title: Cross-project scope promotion defaults to propose; apply rescopes to shared, global only for eligible types in 3+ projects
type: ddr
date: 2026-12-06
status: accepted
supersedes: null
tags: ["consolidate", "scope", "promotion"]
---

**Decision:** consolidate.cross_project_promotion is off|propose|apply, default propose: nexus_consolidate reports clusters of approved project-scoped memories that the confirm gate says state the same fact in 2+ projects with average effective confidence >= 0.8, and changes nothing. apply rescopes the canonical (cluster seed) to shared with project NULL, or to global when its type is in GLOBAL_ELIGIBLE_TYPES and it appears in 3+ projects, supersedes the copies, and records memory_versions rows with reason consolidate:promote-scope. Cosine reuses dedup_cosine_threshold (0.86). Pending memories are never candidates.

**Alternatives:** Default apply (rescoping is visible across all projects and hard to notice if wrong). Promote straight to global at 2 projects (global memories help 19% vs 38% for project, FEAT-048). Let the extractor guess scope at capture (the current noisy route).

**Reason:** Gives shared scope a data-driven route instead of an extractor guess. Live estimate: ~11 qualifying clusters before the confirm gate, small enough to review by hand from the propose output before switching to apply.
