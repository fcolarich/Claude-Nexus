---
id: FEAT-20261208034412-da
title: Haiku relevance gate on borderline recall injections
status: planned
date: 2026-12-08
links: []
tags: ["recall", "haiku", "precision", "inbox:b046d008d451"]
---

A Haiku call filters prompt-recall candidates before injection. Deferred because of hook latency (Haiku 2-10 s vs reranker ~70 ms) and because Haiku sees less context than the judge that labelled 'helped'. Acceptance test: replay the ~8,367 judged injections through Haiku keep/drop; it must beat the 0.2 score floor (precision ~21% -> 35-40%). Cheapest form: call Haiku only for borderline reranker scores 0.2-0.4.

Filed from capture entry (session 6f17e6fc-a772-422b-ad04-a10cf3e4108d).

**Note (2026-12-12):** Deferred (user decision). The acceptance test as written relies on judge helped labels, which agree with hand labels near chance (kappa 0.077), so it cannot show the gate helps. Before building: redefine the acceptance test on hand labels or the refreshed recall corpus (FEAT-040).
