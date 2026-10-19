---
id: FEAT-20261019222205-f2
title: Check whether the pre-compact hook mines memories, not only telemetry (vault: Persistent Memory Schema)
status: implemented
date: 2026-10-19
links: []
tags: ["capture", "compaction", "vault"]
---

Needs research: the vault recommends a pre-compact memory mining hook so nothing is lost across compaction. nexus writes nexus-post-compact-telemetry.jsonl; confirm the reflector runs on PreCompact (runner.ts runs the feedback pass there) and extracts from the window about to be compacted.
