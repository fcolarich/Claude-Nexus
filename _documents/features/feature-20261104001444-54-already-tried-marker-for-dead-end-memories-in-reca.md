---
id: FEAT-20261104001444-54
title: 'Already tried' marker for dead-end memories in recall
status: implemented
date: 2026-11-04
links: ["DDR-20261206195122-ba"]
tags: ["recall", "dead-end", "inbox:2108d5637257"]
---

Implemented 2026-12-06 (1f1673f). renderFull prefixes type 'failure' memories (the dead-end kind in routing-policy.ts) with '[already tried — failed] ', in both prompt-time and SessionStart injection. The rest of the injected format is unchanged.
