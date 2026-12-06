---
id: FEAT-20261206191506-66
title: Calibrate the recall helpful-verdict judge against hand labels
status: planned
date: 2026-12-06
links: ["PROP-20261013-011940", "PROP-20261020-214943"]
tags: ["eval", "governance", "feedback"]
---

Governance reinforces, demotes and retires memories on the LLM judge's helpful/not verdicts in recall_events, but nothing measures whether the judge agrees with a human. Hand-label about 40 judged recall events, compute agreement (Spearman / accuracy) and, where the judge reports confidence, ECE and AUROC; use the result to pick the judge model and prompt, and to decide how much weight governance may put on a single verdict. Sources: PROP-20261013-011940 (Judge calibration against hand labels), PROP-20261020-214943 (ECE Plus AUROC Calibration Eval).
