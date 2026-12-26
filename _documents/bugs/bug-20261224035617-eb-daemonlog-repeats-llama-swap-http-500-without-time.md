---
id: BUG-20261224035617-eb
title: daemon.log repeats llama-swap HTTP 500 without timestamps
status: in-progress
date: 2026-12-24
links: []
tags: ["daemon", "embeddings", "inbox:8c2a7eaea369"]
---

`~/.claude/memories/daemon.log` repeats `[embeddings] llama-swap returned HTTP 500` while a direct embeddings call returns 200. The lines have no timestamps, so the failures cannot be dated or matched to a request, and the cause is unknown. Add a timestamp and the start of the server's answer to the line first.

Filed from capture entry (session 13114fca-3ffc-4a40-a284-d87bdf645c71).

2026-12-26: a likely source of the embedding 500s is BUG-20261224035610-ed: every consolidation resent that memory, while a short direct call returned 200. The reranker 500s are not explained. Check the dated lines once the daemon runs the new build.
