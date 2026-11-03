---
id: FEAT-20261104001445-f6
title: Stronger worthiness pre-filter before the Haiku capture call
status: planned
date: 2026-11-04
links: []
tags: ["capture", "observer-gate", "inbox:d9437daa3e03"]
---

Needs research: the observer gate (any user message OR >=4 exchanges OR a tool error) passes almost every window to Haiku. Add a titan-style four-gate worthiness pre-filter (shallow exchange, transport noise, trace metadata, meaningful signal) plus a re-derivation rule (skip what can be re-derived from code). Goal: fewer wasted Haiku calls and less noise at capture.

Filed from capture entry (session 68449c0b-9043-41a2-b4ff-845349767549).
