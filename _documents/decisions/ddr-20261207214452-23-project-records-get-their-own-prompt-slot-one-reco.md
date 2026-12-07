---
id: DDR-20261207214452-23
title: "Project records get their own prompt slot: one record, 1200 chars, rerank floor 0.3"
type: ddr
date: 2026-12-07
status: accepted
supersedes: null
tags: ["recall", "records", "injection-budget", "FEAT-065"]
---

**Decision:** At most recall.records_limit (1) record is injected per prompt, after the memories inside the same <nexus-recalled-memory> block, rendered as `## Project record <ID> [<status>] <title>` followed by its body. ADR/DDR bodies are cut to the Decision and Reason paragraphs; any body over recall.records_max_chars (1200) is trimmed to its query-relevant part. A record is ranked by its raw rerank score alone (records have no confidence or help rate) and must clear recall.records_min_score (0.3). The slot has its own budget, so memories keep their 3000-character budget. records_limit 0 turns the lane off.

**Alternatives:** Share the memories' 3000-character budget and top-3 cut: a long ADR would crowd out memories. Inject the whole record file: Alternatives and history spend the budget without stating the rule. Use the memories' 0.2 final-score floor: records skip the confidence multiplier, so their raw scores run higher and need a stricter floor.

**Reason:** One record keeps the per-prompt context bounded (3000 + 1200 characters at most) while still surfacing the decision or open bug that matches the prompt.
