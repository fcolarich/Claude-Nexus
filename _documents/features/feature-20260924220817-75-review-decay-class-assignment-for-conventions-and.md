---
id: FEAT-20260924220817-75
title: Review decay_class assignment for conventions and preferences
status: implemented
date: 2026-09-24
links: ["FEAT-018"]
tags: ["decay", "needs-research"]
---

Needs research: approach not yet decided. On 2026-09-24, 1,205 of 4,713 live memories (26%) sat below the 0.3 effective-confidence floor, including 230 conventions and 13 preferences. The LLM-judged decay_class (FEAT-018) often gives conventions implementation or api_contract, which decay within weeks, although decay.ts documents stable as the class for preferences and conventions. Prompt recall no longer applies the floor, but session-start bulk recall still does, so these memories vanish there. Investigate whether conventions/preferences should default to stable, whether the extraction prompt should be tightened, or whether a one-time reclassification is warranted.
