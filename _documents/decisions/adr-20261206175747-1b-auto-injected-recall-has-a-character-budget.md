---
id: ADR-20261206175747-1b
title: Auto-injected recall has a character budget
type: adr
date: 2026-12-06
status: accepted
supersedes: null
tags: ["recall", "injection", "distill", "mega-memory"]
---

**Decision:** Prompt-time auto-injection (recallByQuery) injects at most recall.prompt_max_chars = 3000 memory-body characters per prompt and recall.prompt_max_chars_per_memory = 1500 per memory. A longer body is cut by trimToRelevant (recall.ts): split into paragraphs (sentences if there is only one), keep the segments with the most distinct query-term overlap, emit them in their original order and append '...(trimmed, id X)' so the full memory can still be fetched. Items are walked in rank order; one that would push the total over budget is skipped, not a stop (a smaller later one may fit); rank 1 is always kept; recall_events records only what was injected. Upstream, distill refuses a merge whose body exceeds MAX_MERGED_BODY_CHARS = 2500 (counted as skippedOversize; members stamped distilled_at so the cursor advances; sources left intact), and the merge prompt lets the model reply {"skip":true} when the facts cannot fit, which is counted the same way. scripts/split-mega.mjs splits existing live memories over 3000 chars into 2-6 parts of at most 1500 chars each and rejects any split that loses an identifier of the original (identifier-loss veto via extractIdentifiers); dry-run by default, --apply snapshots via VACUUM INTO and supersedes the original with the parts.

**Alternatives:** Truncating an oversize distill merge: rejected, truncation drops identifiers. Stopping at the first over-budget item: rejected, a smaller lower-ranked memory may still fit. Relying on prompt_limit alone (max 3 memories, DDR-20261019222145-9f): it bounds the count, not the size.

**Reason:** The 2026-12-06 evaluation measured an average of 4.1 KB injected per prompt, 18% of prompts over 8 KB, max 36 KB. A 10 KB injection overflowed the hook output into a file and only a 2 KB preview reached the model. 30 live memories were over 3 KB (avg 5.8 KB); one of them took 24% of a week's injections.
