---
id: BUG-20261116035514-e8
title: Recall ledger rows can be written for injections the hook never delivered (suspected)
status: fixed
date: 2026-11-16
links: []
tags: ["recall", "governance", "prompt-hook", "inbox:0194ead0817a"]
---

recallByQuery records recall_events (src/core/recall.ts:420) before the UserPromptSubmit hook emits its output. If the hook's 2 s deadline fires after the rows are written, the memories are counted as injected and later judged, although the model never saw them. Suspected cause of about 65 unexplained 'reviewed' rows; it depresses the helped-rate used for governance. Unconfirmed. Fix direction: record the ledger only when the hook actually emits.

Filed from capture entry (session ca54e61a-9c1f-4b40-9c69-2045e8f36209).
