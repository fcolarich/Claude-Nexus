---
id: BUG-20261224035612-37
title: Uppercase AND, OR or NOT in a prompt breaks full-text recall
status: fixed
date: 2026-12-24
links: []
tags: ["recall", "fts", "inbox:2fb83d220156"]
---

`sanitizeFts5Query` (src/core/search.ts:58) passes uppercase AND, OR and NOT through as FTS5 operators, and prompt recall calls it on the raw prompt text (src/core/recall.ts:361). One such word turns off the OR joining of long prompts, so the full-text lane usually returns nothing. A trailing NOT is an FTS5 syntax error that the hook's `main().catch` swallows, so recall is lost without a message. Quote the operators when the text is a prompt, and keep them only for explicit searches.

Filed from capture entry (session 13114fca-3ffc-4a40-a284-d87bdf645c71).
