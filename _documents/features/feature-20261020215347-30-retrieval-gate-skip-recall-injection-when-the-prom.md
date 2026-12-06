---
id: FEAT-20261020215347-30
title: Retrieval gate: skip recall injection when the prompt needs none
status: implemented
date: 2026-10-20
links: ["PROP-20261020-214911", "PROP-20261020-215023", "PROP-20261020-215036", "DDR-20261206214835-05"]
tags: ["recall", "token-efficiency"]
---

Implemented as recall.gate (src/core/recall-gate.ts, shouldSkipRecall: slash_command, acknowledgement, blob, no_content_words), checked after min_words in prompt-runner. Default off: on 7155 judged prompt events it suppressed 1.1% of helped and 1.1% of not-helped events, so it does not discriminate, and min_words already drops short acknowledgements. Re-measure with scripts/measure-recall-gate.mjs once recall_events.prompt has fresh data.
