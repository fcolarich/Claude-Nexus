---
id: BUG-20261213035446-a3
title: Drained sessions get no digest or meta refresh
status: fixed
date: 2026-12-13
links: ["BUG-20261208035004-24"]
tags: ["capture-alert", "digest", "inbox:83a75262d35a"]
---

The capture-alert drain (afterReflect, called from src/capture/runner.ts:153) only re-runs capture for held sessions. It skips refreshSessionMeta, the session digest and the feedback pass, so a session that ended during an auth/quota outage, and whose SessionEnd digest failed, never gets a digest or refreshed metadata after the drain captures it.

Filed from capture entry (session 13114fca-3ffc-4a40-a284-d87bdf645c71).
