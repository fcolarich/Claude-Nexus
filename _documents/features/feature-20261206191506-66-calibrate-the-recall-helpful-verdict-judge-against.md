---
id: FEAT-20261206191506-66
title: Calibrate the recall helpful-verdict judge against hand labels
status: planned
date: 2026-12-06
links: ["PROP-20261013-011940", "PROP-20261020-214943", "ADR-20261207132014-c1"]
tags: ["eval", "governance", "feedback"]
---

Scored 2026-12-07 (scripts/judge-calibration.mjs --score on .flow/judge-calibration/sheet.md): 31 labelled, 9 skipped. Accuracy 0.548, Cohen's kappa 0.077 (chance level). Judge helped: 15, of which human helped 3 (precision 0.20). Judge not-helped: 16, of which human not 14 (0.875). Caveat: the sheet shows only the next assistant turn, narrower than the judge's 60k-char window; n is small.

Parked 2026-12-07: the judge is off and its recorded verdicts are inert (ADR-20261207132014-c1). The unmerged rework (judge sees the injected memory text, window from the injection, evidence-verified verdicts, rejudge mode) is on local branch worktree-agent-ad953f859dc89f521. Resume only if a usefulness signal is wanted again; re-score against hand labels before turning it on.
