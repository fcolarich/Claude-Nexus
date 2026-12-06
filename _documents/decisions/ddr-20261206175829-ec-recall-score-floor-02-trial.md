---
id: DDR-20261206175829-ec
title: Recall score floor 0.2 (trial)
type: ddr
date: 2026-12-06
status: accepted
supersedes: DDR-20261111034746-90
tags: ["recall", "injection", "score-floor", "trial"]
---

**Decision:** recall.min_score is raised from 0.1 to 0.2: prompt-time auto-injection drops memories whose final score (rerank x decayed confidence x help rate) is below 0.2. This is a trial started 2026-12-06: roll back to 0.1 if the 30-day helped rate drops below 20%. Caveat: the judge model changed on 2026-11-02, so helped rates across that date are not comparable (NOTE-20261206175806-bd).

**Alternatives:** Keep the 0.1 floor from DDR-20261111034746-90.

**Reason:** Prompt injections scoring below 0.2 were 40% of all prompt injections and were judged helped about 12% of the time.
