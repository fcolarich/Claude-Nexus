---
id: FEAT-20261104001449-c9
title: Two-pass capture: Haiku candidates then a keep/discard judge with reason codes
status: planned
date: 2026-11-04
links: []
tags: ["capture", "judge", "quality", "inbox:127951b6636d"]
---

Needs research: pass 1 (Haiku) emits trigger->action->why candidates with evidence; pass 2, a separate judge, keeps or discards each with a reason code (no trigger, derivable from code, already in CLAUDE.md, book/life content, narration, wrong scope). Motivation: audit found 28% of sampled memories were noise and no capture-time relevance gate. Build the replay harness first so the judge can be measured against marked windows (target keep-rate >= 50%). Related: FEAT-057 (instinct-style atomic fields).

Filed from capture entry (session 68449c0b-9043-41a2-b4ff-845349767549).
