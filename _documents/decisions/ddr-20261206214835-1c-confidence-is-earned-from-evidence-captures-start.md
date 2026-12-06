---
id: DDR-20261206214835-1c
title: Confidence is earned from evidence: captures start at 0.6, deliberate memories at 0.9, each helped verdict adds 0.05
type: ddr
date: 2026-12-06
status: accepted
supersedes: null
tags: ["confidence", "capture", "governance", "recall"]
---

**Decision:** The extractor's self-rated confidence only decides review_status (>= auto_approve_confidence approves). Stored confidence is capture.start_confidence (0.6) for auto-captured memories and remember.start_confidence (0.9) for nexus_remember, /remember, remember_batch and correction-sourced captures (verbatim set); an explicit caller confidence still wins. recordFeedback adds remember.helped_bump (0.05, capped at 1.0) on every helped=1 verdict; not-helped stays with governByHelpRate and retireNeverHelped. Time decay stays the existing decay_class/effectiveConfidence. Capture-merge (expand.ts) now keeps the match's confidence instead of max(match, candidate model score); distill already keeps the cluster max. scripts/rescore-confidence.mjs recomputes existing rows (dry-run default, --apply snapshots first); not applied to the live DB.

**Alternatives:** Keep model confidence (88.5% of memories >= 0.85, recall rate non-monotonic in it). Start captures at 0.7-0.8 (fewer drop-outs, weaker separation from deliberate memories). Bump only through governByHelpRate after MIN_EVALUATIONS (too slow for new memories to earn rank).

**Reason:** User design: captured memories must earn confidence by being useful, deliberate ones start high and decay. Replay of 60 days of prompt recall events: start 0.6 keeps 98.4% of injections (2630/2674) and 937/941 helped events; the loss is captured memories that never helped. Rescore dry run moves average confidence 0.826 -> 0.610 (captured 0.835 -> 0.592, deliberate 0.715 -> 0.830).
