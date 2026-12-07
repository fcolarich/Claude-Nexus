---
id: FEAT-20261019233432-a1
title: Tighten global-scope capture (global memories help half as often as project ones)
status: cancelled
date: 2026-10-19
links: ["ADR-20261207132014-c1"]
tags: ["capture", "scope"]
---

Needs research: 30d judged helped-rate is global 19% vs project 38% vs shared 33% (2026-10-19). Options: require higher confidence for global scope at extraction, narrow GLOBAL_ELIGIBLE_TYPES further, or demote global in prompt ranking. Re-measure after 2-3 weeks of judged data with capture healthy before choosing. Cancelled 2026-12-07: the only evidence was the judged helped-rate, and the judge is now off because its helped verdicts were mostly false positives (ADR-20261207132014-c1). Reopen only with evidence that does not come from that judge.
