---
id: ADR-20261206214835-cf
title: Migration 31: recall_events.prompt stores the redacted, truncated prompt behind each prompt-time injection
type: adr
date: 2026-12-06
status: accepted
supersedes: null
tags: ["schema", "migration", "recall", "eval", "privacy"]
---

**Decision:** Migration 31 adds recall_events.prompt TEXT. recordRecallEvents fills it only for source 'prompt' (hook via daemon /record_recall, degraded fallback, recallByQuery); other sources store NULL. The prompt passes redactPrompt in recall-events.ts: a narrow set of high-confidence credential patterns (private keys, AWS/GitHub/Slack/Stripe/sk- keys, JWTs, Bearer tokens, user:pass@ URLs, api_key=/password= assignments), then whitespace collapse and a 300-char cut. scripts/backfill-recall-prompts.mjs reconstructs historical prompts from transcripts (plain user messages, queued_command attachments, isMeta messages, slash commands; 97.2% coverage on a snapshot); scripts/export-judged-recalls.mjs writes judged (prompt, memory, helped) rows as jsonl for the eval corpus.

**Alternatives:** Keep no prompt and reconstruct from transcripts at analysis time (transcripts get deleted or moved, and the join is fragile). Restore the broad secrets scrubber (ADR-20261103100008-6f removed it as flimsy). Store a prompt hash only (useless as a training label).

**Reason:** The user approved storing prompts. Every judged event becomes a labelled example for threshold, reranker and gate tuning, and keeps the eval corpus fresh (FEAT-20260924220817-24). Redaction stays narrow in line with ADR-6f; the 300-char cut bounds what is kept.
