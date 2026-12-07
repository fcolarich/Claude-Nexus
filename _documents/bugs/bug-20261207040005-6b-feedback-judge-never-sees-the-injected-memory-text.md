---
id: BUG-20261207040005-6b
title: Feedback judge never sees the injected memory text
status: wontfix
date: 2026-12-07
links: ["FEAT-20261206191506-66", "ADR-20261207132014-c1"]
tags: ["feedback-judge", "inbox:25051e38ecd3"]
---

The judge input is rebuilt from the transcript, and the builder drops hook attachments, so the injected memory text is absent (0 of 15 rebuilt inputs). Verdicts are guessed from topic overlap, e.g. behaviour that comes from CLAUDE.md is credited as 'helped'. Fix: mark the injection point in the judge input and start its window at that prompt.

Filed from capture entry (session 4dfacf0d-8051-4589-9f1e-f5bd82a41c66).
