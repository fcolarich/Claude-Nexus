---
id: FEAT-20261020215347-30
title: Retrieval gate: skip recall injection when the prompt needs none
status: planned
date: 2026-10-20
links: ["PROP-20261020-214911", "PROP-20261020-215023", "PROP-20261020-215036"]
tags: ["recall", "token-efficiency"]
---

Cheap pre-check before nexus recall on UserPromptSubmit: trivial or self-contained prompts get no injection (query-generation gate, empty-query skip, direct-answer escape). Measure against recall-help rate so it does not suppress useful injections. Sources: PROP-20261020-214911, PROP-20261020-215023, PROP-20261020-215036.
