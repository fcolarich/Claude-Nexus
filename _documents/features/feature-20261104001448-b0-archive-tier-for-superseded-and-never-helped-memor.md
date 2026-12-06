---
id: FEAT-20261104001448-b0
title: Archive tier for superseded and never-helped memories
status: cancelled
date: 2026-11-04
links: []
tags: ["retirement", "recall", "storage", "inbox:ade804d7ed9c"]
---

Cancelled 2026-12-06: already covered. retire.ts moves memories (with their supersede chains) into memories_retired, restorable until purge; retireNeverHelped floors never-helped memories; the archivist retires routed ones; superseded rows (89% of the table) are already excluded from recall, vectors and distill. Only compaction of superseded rows is missing, which is not worth the risk to identifier provenance.
