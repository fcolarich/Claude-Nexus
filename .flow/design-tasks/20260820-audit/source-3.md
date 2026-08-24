# Feature Status Verification — 26 Planned Features

**Source**: C:/Fran/claude-nexus/.flow/design-tasks/20260820-audit/status-verification.md

## Summary

This document audits 26 planned features for Claude Nexus, verified 2026-08-20 by reading source code directly and cross-checking against the implementation plan. The implementation plan's KEEP/DEFER designations describe intent and priority rather than actual build status. Four features have shipped: the secret-redaction guard (FEAT-001), which implements pattern detection for AWS/GitHub/Slack/Stripe/Anthropic/OpenAI/Google/npm keys plus Shannon-entropy backstop, gated in both strict (pre-extraction) and full (post-extraction) modes; and three VCC prompt-tuning features that add phase-section-cue handling, raise extraction candidate limits for the VCC path, and validate ADR/DDR IDs before supersede. One feature is partially complete: content_hash column exists on memories and skips re-embedding for atoms, but not for the memories table itself. The remaining 21 features remain unbuilt, including explicitly deferred items (structural/graph memory, window-only extraction), pure research items (loop-prevention memory tracking, topic drift signals), and missing implementations across evaluation (jina-reranker-v3), core capabilities (non-git slug fallback, query rewriting), and optimization (reduced-dimension embeddings, constrained decoding, tunable embedding weights). Several features are interdependent: constrained decoding depends on local model co-residency, and both lack spike code artifacts.

## Key facts

- Feature status verified against source code in `src/` by inspection of feature files and cross-check against implementation plan
- 4 features marked DONE: FEAT-001, FEAT-20260730150641-ad, FEAT-20260730150650-7f, FEAT-20260730150659-74
- FEAT-001 implements `SECRET_PATTERNS` table covering AWS, GitHub, Slack, Stripe, Anthropic, OpenAI, Google, npm keys, JWT, connection strings, bearer tokens, and PEM blocks with Shannon-entropy backstop via `shannonEntropy` and `applyHighEntropyBackstop` functions
- Secret-redaction guard wired into `src/capture/reflector.ts:168-189` with gate 1 (strict mode) pre-extraction and gate 2 (full mode via `redactCandidate`) post-extraction
- FEAT-ad phase-section-cue prompt instruction present verbatim in `src/capture/extract.ts:107` SYSTEM_PROMPT: "If the transcript contains '### Phase:' headings ... treat each phase section as an independent extraction unit ... scan every phase for durable facts"
- FEAT-7f sets `MAX_CANDIDATES_GENERIC = 20` and `MAX_CANDIDATES_VCC = 40` in `src/capture/extract.ts:30-31` with context-aware selection at line 187
- FEAT-74 validates ADR/DDR IDs via `readDecisionIndex(opts.cwd)` and `validIds` set; `isReferenceUpgrade()` (line 87-96 of reflector.ts) requires `validIds.has(id)` before returning true to gate supersede at line 204
- FEAT-3d (content_hash skip-on-unchanged): column exists on memories table and is populated on write (`src/core/memories.ts:69-87`), wired into atoms path in `src/indexer/indexer.ts:117-140` via `existing.content_hash === atom.content_hash` check, but no equivalent hash-gated skip pass exists for the memories table itself
- 21 features remain not done, including 2 explicitly deferred per plan (FEAT-004 structural/graph memory, FEAT-3e window-only extraction) correctly left untouched
- FEAT-002 (jina-reranker-v3 evaluation): `src/core/reranker.ts:3` comment and `src/core/recall.ts:297` still reference `jina-reranker-v2-base-multilingual` with no v3 pin or comparison code
- FEAT-003 (non-git fallback): `src/core/project-root.ts:31-44` `resolveGitProjectRoot()` catch block still returns `cwd;` unchanged with no non-git heuristic added
- FEAT-005 (gate promotions by hit_count): `src/mcp/server.ts:729-746` `nexus_promotions` SQL filters only on `promotion_target != 'none' AND promoted_to IS NULL AND review_status != 'rejected' AND superseded_by IS NULL` with no `use_count`/`help_rate` threshold clause despite columns existing on memories table
- FEAT-cf (incremental-window validation harness) had scratch harness cleaned up per project convention and never rebuilt as committed artifact
- FEAT-2d (vcc_compact rendering fix and shrink re-enable): `src/capture/reflector.ts:289-297` shows `vcc.compactFileInPlace(...)` call still commented out with note "DISABLED 2026-07-24" and rendering-quality fix not evidenced anywhere in codebase
- RRF_K = 60 hardcoded in `src/core/rrf.ts:7`, `src/core/search.ts:100`, and `src/core/links.ts:16` with no `embedding_weight`/`text_weight` config surface in extraction_models.yaml (FEAT-68)
- nexus_search filter params in `src/mcp/server.ts:60-69` remain flat optional strings (project, type, scope) with no compound filter schema or SQL generation for eq/in/and/or operators (FEAT-81)
- prompt-runner.ts line 78-83 passes raw trimmed prompt directly to `recallByQuery` with no rewrite step (FEAT-8e)
- FEAT-eb (constrained decoding) and FEAT-2a (local model co-residency) are doubly blocked with no spike or XGrammar/llguidance/GBNF references anywhere in src/
- No evidence found in code for loop-prevention memory tracking (FEAT-5a), topic-drift signal aggregation (FEAT-bd), or 3-axis quality rubric (FEAT-ce)

## Open questions

- Why was the scratch harness for FEAT-cf removed and not rebuilt as a committed artifact—was it deemed unnecessary for ongoing validation?
- What is the status of the ADR-015 gate that blocks FEAT-2d (vcc_compact rendering fix and shrink re-enable)—are other items dependent on it?
- For FEAT-3d, is the absence of memory-table hash-gating an oversight, a deferred follow-up, or intentional pending other capacity decisions?
- Among the 21 unbuilt features, which are prioritized for the next build cycle, and what drives sequencing decisions?
- Has the "shared-addendum regression" trigger that would re-activate FEAT-3e (window-only extraction) ever been evaluated, or is this permanently deferred?
