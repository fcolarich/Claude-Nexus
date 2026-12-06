---
id: FEAT-20261206191507-80
title: Absolute stale_after expiry for time-bound memories
status: implemented
date: 2026-12-06
links: ["PROP-20261019-221534", "FEAT-20261019222205-ca", "ADR-20261206195122-65"]
tags: ["storage", "recall", "decay"]
---

Implemented 2026-12-06 (e842e54, migration 29). Nullable memories.stale_after (ISO). The extractor sets it only for explicitly time-bound facts; nexus_remember/_batch and daemon /remember accept it; unparseable dates are dropped, never guessed. recallByQuery and bulk recall exclude expired rows (NOT_EXPIRED in src/core/recall.ts); an unparseable stored value stays live. Governance/health lists expired memories. Merges (distill, expand, consolidate promotion) keep the earliest stale_after of their sources.
