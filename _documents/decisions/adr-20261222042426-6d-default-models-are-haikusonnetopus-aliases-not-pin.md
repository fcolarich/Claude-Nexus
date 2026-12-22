---
id: ADR-20261222042426-6d
title: Default models are haiku/sonnet/opus aliases, not pinned version IDs
type: adr
date: 2026-12-22
status: accepted
supersedes: null
tags: ["inbox:9e2e18e8cfde"]
---

**Decision:** claude-nexus and the two uber-db benchmark runners default to the `haiku`, `sonnet` and `opus` aliases; claude-nexus resolves them through the installed claude CLI.

**Alternatives:** Not recorded.

**Reason:** Defaults then follow current models. Tradeoff: eval results across model releases are not directly comparable, and resuming a half-finished run can mix models.

Filed from capture entry (session 9a0da704-bc40-4404-b7fe-9d08a79afb66).
