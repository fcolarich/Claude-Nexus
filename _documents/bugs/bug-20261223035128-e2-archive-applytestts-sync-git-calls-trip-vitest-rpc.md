---
id: BUG-20261223035128-e2
title: archive-apply.test.ts sync git calls trip vitest RPC timeout
status: fixed
date: 2026-12-23
links: ["f84024b"]
tags: ["tests", "inbox:5861d8295502"]
---

`src/capture/archive-apply.test.ts` blocks its vitest worker with synchronous git calls for 60-72s, so vitest's reporting times out: unhandled error, shard exits 1 although all tests pass. File passes cleanly when run alone.

Filed from capture entry (session b2501a3a-e4bf-4610-ba2e-070ca9238199).
