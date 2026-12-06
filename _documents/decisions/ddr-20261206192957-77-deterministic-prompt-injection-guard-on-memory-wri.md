---
id: DDR-20261206192957-77
title: Deterministic prompt-injection guard on memory writes: 7 rules, drop on capture, reject on explicit remember
type: ddr
date: 2026-12-06
status: accepted
supersedes: null
tags: ["capture", "security", "prompt-injection", "remember"]
---

**Decision:** src/capture/injection-guard.ts holds 7 deterministic rules: ignore-previous-instructions, role-reassignment, new-instructions, fake-role-tag, conceal-from-user, exfiltrate-data, pipe-remote-to-shell. Phrase rules ignore quoted or backticked mentions. Imperative mood is deliberately not a signal (Use tabs is a normal preference). Capture drops matching memories and counts them as injection_dropped in the reflector. nexus_remember, nexus_remember_batch and daemon /remember reject with the rule name; a batch is rejected whole. Secret redaction stays removed (ADR-20261103100008-6f). Live-DB check: 2 false positives of 28,909 memories (Unity CLI install notes), accepted.

**Alternatives:** Flag imperative mood (would hit ordinary preferences). Model-based classifier (cost, nondeterminism). Sanitize or redact matched spans instead of dropping (leaves a mangled memory). Reject only a batch item rather than the whole batch (partial writes of a suspicious payload).

**Reason:** Memories are replayed into future prompts, so injected text from fetched pages or tool output must not become one. Precise deterministic markers give a low false-positive rate (2 of 28,909) with no model call.
