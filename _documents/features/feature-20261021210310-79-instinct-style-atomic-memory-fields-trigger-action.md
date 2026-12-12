---
id: FEAT-20261021210310-79
title: Instinct-style atomic memory fields: trigger, action, evidence list, numeric confidence
status: planned
date: 2026-10-21
links: ["C:/Fran/LLM_Workflow_Optimization/_documents/research/ecc-orchestration-evaluation-20261021-143332-synthesis.md"]
tags: ["memory", "needs-research"]
---

Needs research: implementation approach not yet decided. ECC continuous-learning-v2 stores atomic instincts (trigger, action, confidence 0.3-0.9, domain, project|global scope, evidence) with promote-on-recurrence across 2+ projects and a git-remote-hash project id. Nexus already has promotions, decay and help-rate governance; compare before adding anything. Dedup targets: promotions hit_count gate, time-based confidence decay, project-slug resolution.

**Note (2026-12-12):** Deferred (user decision). Nexus already covers most of it (promotions hit_count gate, decay, help-rate governance, evidence-derived confidence per DDR-20261206214835-1c); revisit only if a concrete gap shows up.
