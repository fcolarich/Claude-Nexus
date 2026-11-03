---
id: ADR-20261103100008-6f
title: Remove the secret redaction pass from capture and the archivist
type: adr
date: 2026-11-03
status: accepted
supersedes: null
tags: ["capture", "secrets", "routing", "archivist"]
---

**Decision:** src/capture/secrets.ts (pattern and entropy based redaction), its fixtures and tests are deleted. reflect() no longer scrubs the transcript window before extraction (gate 1) or the extracted memories and route findings (gate 2), ReflectResult loses redactions and redaction_kinds, deps.redact is gone, and archive-apply no longer redacts filing payloads. Text from transcripts reaches the extractor, memories, inbox entries and committed project documents as written.

**Alternatives:** Keep redaction only on the new routing paths (rejected by the user: the whole pass is unreliable). A minimal hard block that drops any finding matching a few high-confidence key prefixes (offered, not chosen). Keep the scrubber and tune its patterns (not chosen).

**Reason:** The user judged the pattern-based pass too flimsy to be worth carrying: it gives false assurance, can rewrite legitimate identifiers, and a miss is invisible. Known cost: a secret pasted into a session can now be stored in nexus.db, an inbox entry, and, once filed, in a local git commit of a project repo. The archivist agent prompt tells the agent not to include secrets, and the archivist never pushes, so review before any push is the remaining control.
