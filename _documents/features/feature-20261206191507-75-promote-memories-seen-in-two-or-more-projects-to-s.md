---
id: FEAT-20261206191507-75
title: Promote memories seen in two or more projects to shared scope
status: implemented
date: 2026-12-06
links: ["PROP-20261021-210902", "FEAT-20261019233432-a1", "DDR-20261206195122-95"]
tags: ["consolidate", "scope", "governance"]
---

Implemented 2026-12-06 (86d3efa). consolidate step 3b clusters approved project-scoped memories greedily (cosine >= dedup_cosine_threshold 0.86, each pair confirmed by confirmMemoryDuplicate); a cluster spanning 2+ projects with average effective confidence >= 0.8 becomes a candidate. Knob consolidate.cross_project_promotion off|propose|apply, default propose (reported in nexus_consolidate output, nothing changes). apply rescopes the canonical to shared (global only for a GLOBAL_ELIGIBLE_TYPES type seen in 3+ projects), supersedes the copies, carries their verbatim/stale_after, and writes memory_versions rows with reason consolidate:promote-scope. Live estimate at 0.86: 27 cross-project clusters, ~11 at confidence >= 0.8 (before the confirm gate).
