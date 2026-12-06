---
id: DDR-20261206214835-05
title: Merge guards: size cap on (distill.max_body_chars 2500), topic-coherence veto and the trivial-prompt recall gate ship off
type: ddr
date: 2026-12-06
status: accepted
supersedes: null
tags: ["distill", "expand", "recall", "eval"]
---

**Decision:** distill.max_body_chars (default 2500): a distill cluster with any source body over the cap is left unmerged (sizeVetoed), capture-merge into a match over the cap falls back to touch-only, and a capture-merge result over the cap is dropped. distill.min_coherence (min pairwise cosine of source vectors, fails open on missing vectors) is implemented and defaults 0. recall.gate (deterministic skip of slash-command, acknowledgement, blob and no-content-word prompts in prompt-runner) is implemented and defaults off.

**Alternatives:** Coherence veto at 0.65 (vetoes ~6% of ordinary clusters with no evidence it catches hubs). Splitting existing hubs (separate tool, scripts/split-mega.mjs). Gate on by default (no discrimination).

**Reason:** Hubs form by chain compounding, not by one incoherent merge: the top 5 recalled memories have 32-170 leaf sources but 1-3 direct sources, and re-embedded hub merge steps (minPair p50 0.67) look like ordinary clusters (p50 0.66). 56% of hub merge steps had a source over 2500 chars vs 3.7% of ordinary clusters, and only 1% of live bodies exceed 2500. The gate suppressed 1.1% of helped and 1.1% of not-helped judged events (7155 events), so it has no discriminating power.
