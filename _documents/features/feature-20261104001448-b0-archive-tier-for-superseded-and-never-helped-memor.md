---
id: FEAT-20261104001448-b0
title: Archive tier for superseded and never-helped memories
status: planned
date: 2026-11-04
links: []
tags: ["retirement", "recall", "storage", "inbox:ade804d7ed9c"]
---

Needs research: 85% of rows are superseded, but retirement only lowers confidence and retired rows stay live in the tables. Add an archive tier: archived memories remain searchable but are excluded from recall and distill, and are compacted to a summary (Beads-style compaction). Open: schema (column vs table), what compaction keeps (identifiers must survive, see ADR-024..026), and reversibility.

Filed from capture entry (session 68449c0b-9043-41a2-b4ff-845349767549).
