---
id: BUG-20261207035119-52
title: Flaky daemon-contract-parity test: nexus_stats is byte-identical
status: fixed
date: 2026-12-07
links: []
tags: ["test", "flaky", "inbox:42d6fb959344"]
---

The daemon-contract-parity test 'nexus_stats is byte-identical' failed once in a full vitest run and passed when run alone. Suspected timing sensitivity (stats computed at slightly different times by daemon and direct path), unconfirmed.

Filed from capture entry (session 6f17e6fc-a772-422b-ad04-a10cf3e4108d).
