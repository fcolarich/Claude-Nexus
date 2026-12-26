---
id: DDR-20261225153407-58
title: No prompt recall on task notifications and session messages
type: ddr
date: 2026-12-25
status: accepted
supersedes: null
tags: ["recall", "injection", "prompt-hook"]
---

**Decision:** The UserPromptSubmit hook injects no memories or project records when the prompt is a background-task notification or a message from another session (task-notification, cross-session-message, agent-message, side-sessions-event, raw or wrapped). The check (isMachineMessage in src/core/recall-gate.ts) always applies, independent of recall.gate. It matches only at the start of the prompt, so a typed prompt that quotes a tag still recalls. Capture alerts are still shown.

**Alternatives:** Add it as a recall.gate rule: that gate is off because its other rules did not discriminate. Keep injecting with a higher score floor for these prompts.

**Reason:** Measured 2026-12-25 on 5056 memories injected since 2026-09-24: these prompts caused about half of all injections, and Claude used new details from 0.5% (notifications) and 1.6% (session messages) of them, against 6.5% for typed prompts. The measure misses paraphrased use, so the comparison is more reliable than the absolute rates.
