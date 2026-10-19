---
id: DDR-20261019234456-cd
title: Daemon runs consolidate on a daily schedule
type: ddr
date: 2026-10-19
status: accepted
supersedes: null
tags: ["daemon", "consolidate", "schedule"]
---

**Decision:** The daemon checks 10 minutes after start and hourly; when ~/.claude/memories/consolidate-last.json is older than daemon.consolidate_every_hours (24; 0 disables) it runs consolidateMemories through the same serialized chain as the MCP tool. The timestamp is written before the run (a crash waits a full interval), manual nexus_consolidate calls reset it, and the scheduler is off for injected test databases.

**Alternatives:** Windows scheduled task: outside the repo and a second process competing for the DB. Manual-only: retirement, contradiction resolution and governance never ran unless someone remembered.

**Reason:** Evidence-based retirement (DDR-20261019225703-8b) only improves memories if consolidate actually runs. Cross-process overlap with the web server or a degraded MCP consolidate is accepted; SQLite busy_timeout serializes writes. Moving preferences/conventions to stable decay also removes the decay-class divergence signal in contradiction pre-filtering for those types; the confidence-gap signal remains.
