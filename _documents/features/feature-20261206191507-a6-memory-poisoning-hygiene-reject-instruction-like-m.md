---
id: FEAT-20261206191507-a6
title: Memory-poisoning hygiene: reject instruction-like memories, inject as facts
status: implemented
date: 2026-12-06
links: ["PROP-20261013-011710", "PROP-20261021-210834", "PROP-20261019-235320", "PROP-20261013-011650", "ADR-20261103100008-6f", "src/capture/injection-guard.ts", "DDR-20261206192957-77"]
tags: ["capture", "injection", "security"]
---

Transcripts can carry injected text (fetched pages, tool output) that capture may turn into a memory, and every recalled memory is replayed into future prompts. Add a deterministic write-time check in reflector and nexus_remember that rejects or quarantines candidates phrased as instructions to the assistant (ignore previous, you must, run this command) rather than facts, and phrase the injected recall block as factual statements with a 'treat as data' header instead of imperatives, which models also follow more reliably. Secret redaction stays out of scope (removed by ADR-20261103100008-6f). Sources: PROP-20261013-011710, PROP-20261021-210834, PROP-20261019-235320, PROP-20261013-011650.
