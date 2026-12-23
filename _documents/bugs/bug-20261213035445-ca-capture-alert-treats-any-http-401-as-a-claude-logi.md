---
id: BUG-20261213035445-ca
title: Capture alert treats any HTTP 401 as a Claude login error and reaches excluded sessions
status: fixed
date: 2026-12-13
links: ["BUG-20261208035004-24"]
tags: ["capture-alert", "inbox:80f1663be6b3"]
---

accountErrorKind in src/capture/capture-alert.ts matches a bare \b401\b as 'auth', so a 401 from an OpenAI-compatible endpoint (e.g. the local embedder) raises an alert telling the user to run claude /login. The UserPromptSubmit hook (prompt-runner.ts:94) shows the alert without checking session origin, so headless and capture-excluded sessions get it too. takeCaptureAlert writes the per-session notified marker before the hook's stdout is written, so a failed write loses the alert. (The bare 'oauth' and '/login' substring matches mentioned in review are already gone.)

Filed from capture entry (session 13114fca-3ffc-4a40-a284-d87bdf645c71).
