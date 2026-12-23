---
id: FEAT-20261208034413-49
title: Retune the session-digest similarity floor and speed up digest backfill
status: implemented
date: 2026-12-08
links: ["FEAT-20261206193846-e5", "ADR-20261206211609-aa"]
tags: ["digest", "session-search", "inbox:a9ba0b4fa9d5"]
---

Needs research: the 0.55 vector floor in session-digest search was tuned on only six digests; retune once more digests exist. Backfilling ~536 sessions takes 6-8 hours (40-90 s per session, many Haiku calls per long transcript); find a cheaper path (fewer calls per transcript, batching).

Filed from capture entry (session 9f418f9e-5245-49ff-b4ca-f8e3658656a2).

**Note (2026-12-12):** Digest backfill has finished (590 of 613 eligible sessions have digests), so the backfill-speed half no longer matters. The floor retune is still open, now with 590 digests to tune on; it needs the embedder (llama-swap is down).

**Note (2026-12-23):** Vector floor raised from 0.55 to 0.60. Labelled eval, 40 topical and 10 off-topic queries, whole vector pool labelled: 92% of relevant sessions kept (0.55: 94%, 0.65: 84%), off-topic results per query 2.0 instead of 3.1. Backfill speed no longer matters, the backfill is done.
