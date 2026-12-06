---
id: FEAT-20261206191507-80
title: Absolute stale_after expiry for time-bound memories
status: planned
date: 2026-12-06
links: ["PROP-20261019-221534", "FEAT-20261019222205-ca"]
tags: ["storage", "recall", "decay"]
---

Nullable stale_after timestamp on memories. The extractor sets it when the fact is explicitly time-bound (version pins, 'until release X', temporary workarounds); recall drops or demotes a memory once it is past, and governance lists expired ones for review. decay_class only provides relative decay and cannot express a hard end date. Source: PROP-20261019-221534 (Absolute Stale-After Timestamp).
