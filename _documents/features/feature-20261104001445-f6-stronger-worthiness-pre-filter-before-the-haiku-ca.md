---
id: FEAT-20261104001445-f6
title: Stronger worthiness pre-filter before the Haiku capture call
status: implemented
date: 2026-11-04
links: []
tags: ["capture", "observer-gate", "inbox:d9437daa3e03"]
---

Implemented 2026-12-07 (063e21d, merged d898e05): worthinessSkip in src/capture/transcript.ts, applied in reflect() after the throttle and under the session lock. It drops windows that are only harness messages, or have under 300 chars of prose and 1,500 in total; a tool error or a user correction/preference always keeps the window. Switch capture.worthiness_gate (default on).

Measured with scripts/replay-worthiness.mjs (read-only replay of real capture calls, 2026-11-02 to 12-07): 1,287 of 3,441 windows (37.4%) yielded nothing, but empty windows look like useful ones; the gate skips 29 (0.8%), none of which had yielded memories. Limits were tuned on the same data, so expect a few false drops. Looser limits (~73 skipped) lost 6 windows with findings. No re-derivation rule: 10 of 20 read-only-tool windows still yielded findings.

Found alongside (ce2215a): the observer gate ran before the Stop throttle, discarding short no-signal windows instead of letting them accumulate (489 of 17,276 Stops, 2.8%). The throttle now runs first.
