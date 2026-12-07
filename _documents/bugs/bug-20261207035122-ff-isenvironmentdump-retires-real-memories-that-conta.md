---
id: BUG-20261207035122-ff
title: isEnvironmentDump retires real memories that contain a stray email address
status: fixed
date: 2026-12-07
links: []
tags: ["capture", "filter", "inbox:a98696c84380"]
---

src/capture/reflector.ts isEnvironmentDump returns true when any email address appears anywhere in the title or body. Distill grab-bag memories with real facts (DOTween pooling, GgCore recipes, SearXNG config) were retired as dumps (13 of 14 flagged). Narrow the rule: match the environment-dump shape (session context headings, env key lists) and treat a lone email in a long multi-topic body as something to redact, not a reason to drop the memory.

Filed from capture entry (session 6f17e6fc-a772-422b-ad04-a10cf3e4108d).
