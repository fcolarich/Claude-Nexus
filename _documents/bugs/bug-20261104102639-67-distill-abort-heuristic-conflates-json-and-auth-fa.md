---
id: BUG-20261104102639-67
title: Distill abort heuristic conflates JSON and auth failures
status: fixed
date: 2026-11-04
links: []
tags: ["distill", "sweep", "inbox:353f36e35e7e"]
---

scripts/distill-sweep.mjs aborts with 'probable auth/extraction-backend failure' when clusters > 0 && created === 0 && rejected === 0. It cannot tell error types apart: four cluster failures that were JSON parse errors were classified as auth failures. The heuristic should classify or log error types separately.

Filed from backlog entry.
