---
id: BUG-20261208034716-de
title: Help-rate demotions made on unreliable judge verdicts were never reverted
status: fixed
date: 2026-12-08
links: ["ADR-20261207132014-c1"]
tags: ["governance", "judge", "confidence", "inbox:b54eb7ec5d41"]
---

About 300 memories were demoted by governByHelpRate (confidence x0.85) on judge verdicts later found near chance (kappa 0.077). Turning the judge off (ADR-20261207132014-c1, f0425df) stops new demotions but leaves those memories at lowered confidence. They can be restored from the logged before/after values.

Filed from capture entry (session 4dfacf0d-8051-4589-9f1e-f5bd82a41c66).
