---
id: NOTE-20261206175806-bd
title: 2026-12 helped-rate drop attribution
date: 2026-12-06
tags: ["recall", "feedback", "judge", "helped-rate", "evaluation"]
status: open
resolved_by: []
---

Read-only attribution of the helped-rate drop seen in the 2026-12-06 evaluation. Data: prompt-source judged recall_events. Periods: Oct = before 2026-11-02, Nov02-15, Nov16+ (values below are Oct -> Nov02-15 -> Nov16+ where three are given, otherwise Oct -> Nov16+).

## Findings

- Overall helped: 37.1% -> 23.3% -> 20.8%. Score >= 0.2 only: 47.0% -> 36.2% -> 29.3%.
- **The judge model changed on 2026-11-02** (commit 4cfef6f: llm.model claude-haiku-4-5-20251001 -> claude-haiku-5-5; the feedback judge uses the default callModel). The drop starts exactly then. The same memories judged in both Oct and Nov16+ went 41.6% -> 22.1%, so a large part of the drop is likely a stricter judge, not worse recall. **Helped-rate trend lines across 2026-11-02 are not comparable.**
- Scope: global 35.2% -> 13.9%, shared 31.2% -> 10.3%, project 41.1% -> 32.6%. Cross-project memories lost the most.
- Memory era: memories created before 2026-11-02 30.5% -> 7.2%; newer memories 42.7% -> 27.5%.
- Body size: > 3000 chars 40.2% -> 32.1%; smaller 35.1% -> 15.5%. Mega-memories win the judge because they contain many facts.
- Workload: in Nov16+, 75% of judged injections came from C--Fran--Unity-unity-workflow-optimization sessions (20.4% helped); every project dropped too.
- Rank 1: 42.5% -> 23.1%. Memories per prompt: 2.44 -> 1.73.

## Consequences

- The 0.2 score-floor trial (DDR-20261206175829-ec, recall.min_score 0.2) has a rollback threshold of a 20% 30-day helped rate; read it against the post-2026-11-02 judge only.

## Follow-up

- Re-judge a sample of October events with claude-haiku-5-5 to calibrate the two judges.
- Consider down-weighting global/shared scope in prompt recall.
