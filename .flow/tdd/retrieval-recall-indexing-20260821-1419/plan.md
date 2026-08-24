# Plan — Retrieval & Recall: hash-gated re-embed skip + contextual header indexing

Session: `retrieval-recall-indexing-20260821-1419`
Branch: `feature/retrieval-recall-indexing`
Complexity: **complex** (routed to Opus for planning) — multi-file refactor spanning sequenced migrations (18: simple ALTER, 19: FTS5 drop+recreate+trigger rewrite), a destructive CLI pass guarded by a VACUUM INTO snapshot, and a labeled eval corpus + 3-way harness serving as the ship gate rather than pass/fail tests.

31 tasks, ~169,000 estimated tokens, executed in 2 batches (batch 1 = task-001..021, source code + gates; batch 2 = task-022..031, eval corpus/harness/rollout/docs).

## Dependency backbone

task-001/002 → task-003 → task-004 → task-005 → task-006 → task-007 →
**task-009 (FEAT-3d live verification gate)** → task-010 (pre-FEAT-ae eval baseline snapshot) →
task-011 (ollama context-window gate) → task-013 → task-014 → task-017 → task-021 →
task-027 (corpus re-embed) → task-028 → task-029 (ship-gate verdict)

Everything under FEAT-ae (task-011 onward) descends from task-011, which itself descends from the FEAT-3d verification gate (task-009) — enforcing the design's fixed deployment order (FEAT-3d ships and is verified before FEAT-ae work begins).

## Tasks

| ID | Title | Files | Depends On | Tokens |
|----|-------|-------|------------|--------|
| task-001 | Migration 18 — add embed_input_hash column + index to memories | src/core/database.ts, src/core/database.test.ts | — | 6000 |
| task-002 | Add EmbedInputRow, buildEmbedInput and embedInputHash to memories.ts | src/core/memories.ts, src/core/memories.test.ts | — | 4000 |
| task-003 | embedMemory embeds via buildEmbedInput and records embed_input_hash on success only | src/core/memories.ts, src/core/memories.test.ts | task-001, task-002 | 4500 |
| task-004 | New src/core/memory-reindex.ts — reindexMemories sweep core | src/core/memory-reindex.ts, src/core/memory-reindex.test.ts | task-003 | 8000 |
| task-005 | reindexMemories edge-case branches and tests | src/core/memory-reindex.ts, src/core/memory-reindex.test.ts | task-004 | 5000 |
| task-006 | snapshotBeforeReembed — VACUUM INTO helper in memory-reindex.ts | src/core/memory-reindex.ts, src/core/memory-reindex.test.ts | task-005 | 4500 |
| task-007 | CLI subcommand: nexus reindex-memories | src/cli/index.ts | task-006 | 7000 |
| task-008 | FEAT-3d lifecycle integration test | src/core/memory-reindex.integration.test.ts | task-005 | 6000 |
| task-009 | GATE: verify FEAT-3d against the live DB before any FEAT-ae work | feat-3d-verification.md | task-007, task-008 | 5000 |
| task-010 | GATE: take the pre-FEAT-ae eval baseline snapshot | eval-baseline-snapshot.md | task-009 | 3000 |
| task-011 | GATE: verify mxbai-embed-large context window before raising truncation | embed-context-window-check.md | task-010 | 2500 |
| task-012 | Extract EMBED_INPUT_MAX_CHARS constant in embeddings.ts | src/core/embeddings.ts, src/core/embeddings.test.ts | task-011 | 4000 |
| task-013 | Add contextHeader() to memories.ts | src/core/memories.ts, src/core/memories.test.ts | task-011 | 4000 |
| task-014 | buildEmbedInput prepends the context header with separate header/body budgets | src/core/memories.ts, src/core/memories.test.ts | task-012, task-013 | 5500 |
| task-015 | Migration 19 — recreate memories_fts as a contentful table with a context column | src/core/database.ts, src/core/database.test.ts | task-011 | 9000 |
| task-016 | Audit and fix FTS delete/rebuild idioms for the now-contentful memories_fts | src/core/search.ts, src/core/database.ts, src/core/search.test.ts | task-015 | 6000 |
| task-017 | Pin CTX_SQL and contextHeader() to byte-identical output | src/core/database.test.ts | task-014, task-015 | 5000 |
| task-018 | Regression test: snippet(memories_fts, 1, ...) still returns body, not header | src/core/search.test.ts | task-016 | 5000 |
| task-019 | Regression test: reranker receives raw body only, never the context header | src/core/recall.test.ts | task-014 | 6000 |
| task-020 | Regression test: query text is embedded raw, never contextualized | src/core/recall.test.ts | task-019 | 4000 |
| task-021 | FEAT-ae integration test — migrations 18+19 compose, header flows to both indexes | src/core/fts-context.integration.test.ts | task-016, task-017 | 7000 |
| task-022 | Eval corpus sampler + 30-row draft corpus | scripts/draft-eval-corpus.mjs, scripts/recall-eval-corpus.jsonl | task-010 | 6000 |
| task-023 | Human-audit labeling pass over the eval corpus | scripts/recall-eval-corpus.jsonl | task-022 | 8000 |
| task-024 | recall-eval.mjs — runner core with three retrieval conditions | scripts/recall-eval.mjs | task-022 | 8000 |
| task-025 | recall-eval.mjs — metrics, results writer, and --self-test | scripts/recall-eval.mjs, scripts/recall-eval-results.json | task-024 | 6000 |
| task-026 | Run the baseline eval against the pre-FEAT-ae snapshot | scripts/recall-eval-results.json, eval-baseline-run.md | task-023, task-025 | 4000 |
| task-027 | Run the one-time full-corpus re-embed | corpus-reembed-run.md | task-021, task-026 | 4500 |
| task-028 | Run the post (feat-ae) eval against the live DB | scripts/recall-eval-results.json, eval-featae-run.md | task-027 | 3500 |
| task-029 | Ship-gate verdict — neutral-or-better across all 3 metrics x 3 conditions | eval-verdict.md | task-028 | 5000 |
| task-030 | CONDITIONAL: grow the corpus to 50 queries and re-run both labels | scripts/recall-eval-corpus.jsonl, scripts/recall-eval-results.json, eval-verdict.md | task-029 | 7000 |
| task-031 | Doc-maintenance protocol: ADR, DDR, file-map, README, feature status | _documents/file-map.md, README.md | task-029 | 6000 |

## Parallelizable groups

- task-001 ‖ task-002 (disjoint roots: database.ts vs memories.ts)
- task-006/task-007 ‖ task-008 (sweep+CLI vs integration test file)
- task-012 ‖ task-013 ‖ task-015 (embeddings.ts / memories.ts / database.ts — max parallelism point)
- task-016 ‖ task-019 (search.ts vs recall.test.ts)
- task-018 ‖ task-020 ‖ task-021 after their deps clear
- task-023 ‖ task-024 (corpus audit vs runner core — runner needs only the schema)

## Planner findings surfaced during planning

1. **Eval baseline timing correction.** The architecture's described pre-embed CLI snapshot would already carry the migration-19 context-bearing FTS index if taken after a FEAT-ae build opens the DB, making the `fts-only` condition identical across baseline/post runs. Fix: task-010 takes a *second*, earlier `VACUUM INTO` at the end of FEAT-3d verification, before any FEAT-ae build ever opens the DB. No design decision changed — the CLI's own pre-embed snapshot still stands as the rollback artifact.
2. **Eval runner DB safety.** The eval runner must open DBs read-only and never trigger the migration entrypoint — opening the pre-migration-19 baseline with a FEAT-ae build present would silently apply migration 19 and destroy the baseline mid-eval. Encoded as a hard requirement in task-024, re-verified in task-026 via an mtime check.

Both are detailed in `impl-spec.md` under "Two clarifications the architecture leaves implicit".

## Constraint ID mapping

Neither design.md nor architecture.md numbers its constraints. `impl-spec.md` assigns D-001…D-018 (D-001–D-007 from design.md `## Constraints`, D-008–D-018 from architecture.md `## Decisions` / `## Open Questions` / design `## Non-goals`), with a resolution table at the top. `tasks.json` task descriptions reference these IDs directly.

## Outputs

- `.flow/tdd/retrieval-recall-indexing-20260821-1419/impl-spec.md`
- `.flow/tdd/retrieval-recall-indexing-20260821-1419/tasks.json` (validated: `feature`, `branch`, `tasks` present; every task has id/title/description/files/depends_on/estimated_tokens/complexity; all `task-NNN` ids well-formed; all `depends_on` references resolve)
