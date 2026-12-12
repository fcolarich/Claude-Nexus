---
id: BUG-20261208035004-24
title: Capture stalls silently when the Claude OAuth session expires
status: fixed
date: 2026-12-08
links: []
tags: ["capture", "auth", "inbox:838bbc5628ee"]
---

The Haiku extraction call fails with 'OAuth session expired and could not be refreshed'; sessions then queue (13 seen waiting) until an extraction succeeds after a manual /login. There is no automatic recovery and no alert, so capture can stop unnoticed.

Filed from capture entry (session 4dfacf0d-8051-4589-9f1e-f5bd82a41c66).
