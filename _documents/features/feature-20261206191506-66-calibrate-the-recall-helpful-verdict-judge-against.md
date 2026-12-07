---
id: FEAT-20261206191506-66
title: Calibrate the recall helpful-verdict judge against hand labels
status: in-progress
date: 2026-12-06
links: ["PROP-20261013-011940", "PROP-20261020-214943"]
tags: ["eval", "governance", "feedback"]
---

Scored 2026-12-07 (scripts/judge-calibration.mjs --score on .flow/judge-calibration/sheet.md): 31 labelled, 9 skipped. Accuracy 0.548, Cohen's kappa 0.077 (chance level). Judge helped: 15, of which human helped 3 (precision 0.20). Judge not-helped: 16, of which human not 14 (0.875). The judge's not-helped verdicts are usable for retirement (retireNeverHelped, governByHelpRate demotion); its helped verdicts are mostly false positives, so helped-driven rewards (remember.helped_bump, help-rate promotion) are noise until the judge is tightened. Caveat: the sheet shows only the next assistant turn, narrower than the judge's 60k-char window; n is small.
