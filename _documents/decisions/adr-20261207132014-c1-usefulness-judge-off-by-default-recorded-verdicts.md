---
id: ADR-20261207132014-c1
title: Usefulness judge off by default; recorded verdicts no longer rank, demote or retire memories
type: adr
date: 2026-12-07
status: accepted
supersedes: null
tags: ["governance", "judge", "recall", "retirement", "feedback"]
---

**Decision:** New config switch feedback.judge (off|on, default and yaml: off). Off means: runner.ts skips the retrospective feedback pass (no judge model call, no new verdicts); loadHelpRates returns an empty map so both recall paths use a neutral 1.0 help multiplier; governByHelpRate, retireNeverHelped and the never_helped rule of findDeadWeight return without acting. This disables the never_helped rule of ADR-20261206175747-74 (its unreviewed rule stays) and the confidence floor for never-helped memories. recall_events and existing verdicts are kept as data. The judge's past effects were undone on the live DB on 2026-12-07 (snapshot nexus.pre-judge-restore-20261207.db first): 58 never_helped units (1,138 rows with their supersede chains) restored from memories_retired, 274 floored confidences lifted to the earliest logged old_confidence, and the 382 never_helped diagnostics renamed never_helped_reverted so expand.ts no longer refuses to grow those memories. Help-rate demotions (x0.85, ~300 memories) were not reverted.

**Alternatives:** Keep the judge running as data only (verdicts recorded, no governance): rejected because the verdicts are not trustworthy enough to be worth the model calls. Merge the rewritten injection-aware judge (sees the rendered injection, must quote evidence from the reply): it swung the other way, 0 of 5 human-helped items judged helped and 1 of 26 not-helped, because most memories shape behaviour rather than supply quotable content. Keep the old judge with governance: it had already retired memories on chance-level verdicts.

**Reason:** Calibration against 31 human labels (feature 66): the old judge scored accuracy 0.548, kappa 0.077 (3/5 helped, 12/26 false positives), yet its verdicts had retired 58 memories and floored 210, and scaled every recall score by 0.5-1.5. Decisions driven by a near-chance signal do more harm than none; stale or wrong memories are still handled by decay, supersession, contradiction detection and the archivist.
