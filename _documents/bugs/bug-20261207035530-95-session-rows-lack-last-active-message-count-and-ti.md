---
id: BUG-20261207035530-95
title: Session rows lack last_active, message_count and title since September; summary overwritten
status: fixed
date: 2026-12-07
links: []
tags: ["sessions", "dashboard", "inbox:0aa54c39d99f"]
---

About 570 sessions captured since September have no last_active, message_count or title; the job that filled them last ran in July, so nexus_sessions shows stale dates. Separately, refreshSessionStatuses in src/web/session-monitor.ts updates sessions.summary from the parsed tail (the pending prompt), overwriting the first-user-message summary. Restore the fill job (or fill on capture) and stop overwriting summary.

Filed from capture entry (session 9f418f9e-5245-49ff-b4ca-f8e3658656a2).
