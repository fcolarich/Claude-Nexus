---
id: FEAT-20261019222205-9d
title: Wrap injected recall blocks in named XML tags (vault: Context Injection Noise Filtering)
status: implemented
date: 2026-10-19
links: []
tags: ["recall", "injection", "vault"]
---

Needs research: vault cluster recommends scoping recall to cwd and wrapping injected context in named XML tags so the model can tell injected memory from user text. Prompt-runner currently emits a markdown header only. Measure whether it changes helped-rate in the ledger.
