---
id: BUG-20261224035618-7b
title: "Flaky test in digest.test.ts: rejected digests"
status: open
date: 2026-12-24
links: []
tags: ["tests", "digest", "inbox:0df3a4f8e8b3"]
---

The test that rejects digests in which the model writes about its task (added in 661411b) failed on its first run, then passed more than 20 times. The cause was not found. The test now records each session's status, so look at that output when it fails again.

Filed from capture entry (session 13114fca-3ffc-4a40-a284-d87bdf645c71).

2026-12-26: not reproduced in 4,110 stress runs of the same path. In the original failure the model was never called, so the digest pass ended early (excluded, transcript missing or nothing new).
