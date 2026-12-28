---
id: BUG-20261228040420-3f
title: The nightly memory merge aborts almost every night
status: open
date: 2026-12-28
links: []
tags: ["inbox:4b8201133a4d"]
---

The sweeps of nexus-distill-nightly end with "ABORTED: backend failed mid-chunk on 3 consecutive chunks" almost every night since at least 2026-12-16, also on 2026-12-28. The logs of Dec 16 to 18 and 21 to 25 show no ENOENT for llama-swap.exe, so the disabled model server is probably not the only cause. The logs of Dec 14, 15, 19 and 20 have no line with totals. Logs: .flow/distill-logs.

Filed from capture entry (session f1aff510-e15a-4d4d-b1c7-b3a0995298b7).
