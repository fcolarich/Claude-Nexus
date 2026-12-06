---
id: FEAT-20261206191507-6b
title: Claim embeddings as an extra recall lane (multi-vector retrieval)
status: planned
date: 2026-12-06
links: ["PROP-20261020-215020", "ADR-20260820230137-dc"]
tags: ["recall", "claims", "needs-research"]
---

Needs research: whether claim coverage is wide enough to help. Each memory can be decomposed into atomic claims (claims.ts, today used only for dedup confirmation). Embed those claims and add them as a further candidate lane before RRF, scoring a memory by its best-matching claim, so a prompt that matches one specific fact inside a long memory still finds it. Requires checking claim coverage across the live corpus and a retrieval-eval comparison before adoption; it changes the claims scope decision (ADR-20260820230137-dc), so it needs an ADR if adopted. Source: PROP-20261020-215020 (Multi-Vector Summary Retrieval).
