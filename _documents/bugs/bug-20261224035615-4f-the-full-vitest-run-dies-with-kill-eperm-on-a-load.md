---
id: BUG-20261224035615-4f
title: The full Vitest run dies with kill EPERM on a loaded computer
status: fixed
date: 2026-12-24
links: []
tags: ["tests", "inbox:c01a8c6f7965"]
---

`npx vitest run` stopped partway with `kill EPERM` and exit code 139 for a shard, without naming a failed test, while other processes used all the CPU. That load is the cause is not confirmed. Running each test file in its own process passed (82 files, 1052 tests).

Filed from capture entry (session 13114fca-3ffc-4a40-a284-d87bdf645c71).

2026-12-26: cause of the EPERM found and reproduced. Tinypool kills a worker again after 1 s; if Windows is already ending it, the kill fails and Node's 'error' event ends the run. `vitest.config.ts` drops that event. The exit code 139 was not reproduced.
