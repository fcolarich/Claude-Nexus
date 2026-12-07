---
id: BUG-20261207040004-54
title: Feedback judge 'helped' verdicts are mostly wrong against human labels
status: wontfix
date: 2026-12-07
links: ["FEAT-20261206191506-66", "DDR-20261206214835-1c", "ADR-20261207132014-c1"]
tags: ["feedback-judge", "calibration", "inbox:0ae40786399a"]
---

On 31 human-labelled items the judge scored accuracy 0.548, kappa 0.077: 'helped' was right 3 of 15 times, 'not helped' 14 of 16. Consumers of 'helped' (remember.helped_bump +0.05 confidence, promotion by help rate) mostly reward memories that did not help. Proposed: set remember.helped_bump to 0, require the judge to cite use of the memory's specific content, and re-run the calibration sheet.

Filed from capture entry (session 4dfacf0d-8051-4589-9f1e-f5bd82a41c66).
