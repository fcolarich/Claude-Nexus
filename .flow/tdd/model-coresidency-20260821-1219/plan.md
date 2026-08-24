# Plan: Local model co-residency for nexus's reranker + embedder

FEAT-20260805151848-2a — branch `feature/model-coresidency`

Source: `impl-spec.md` + `tasks.json` (35 tasks, ~127,000 estimated tokens, complex-tier planning via Opus)

## Batching

Execution runs in 2 batches of ≤30 tasks, split on the phase boundary:
- Batch 1: gating + P0 (baseline capture/parity harness) + P1 (embedder migration) — task-001…task-019
- Batch 2: P2 (reranker migration) + P3 (VRAM measurement, ADR, ops-doc cleanup) — task-020…task-035

## Task table

| ID | Title | Files | Depends On | Tokens |
|----|-------|-------|------------|--------|
| task-001 | Probe environment capabilities: GPU/VRAM, FastEmbed execution provider, Ollama dependents | gating-environment.md | — | 2000 |
| task-002 | Record llama-swap pool preconditions and confirm cross-repo write access | gating-preconditions.md, llama-swap/config.yaml, local-reranker-mcp/server.py | — | 3000 |
| task-003 | TDD red: unit tests defining the parity gate contract | tests/parity-gates.test.ts | — | 5000 |
| task-004 | TDD green: implement scripts/parity-gates.mjs pure comparison functions | scripts/parity-gates.mjs, tests/parity-gates.test.ts | task-003 | 4000 |
| task-005 | Build verify-model-parity.mjs CLI skeleton, fixture corpus and baseline I/O | scripts/verify-model-parity.mjs | — | 4500 |
| task-006 | Implement --capture against the pre-migration transports | scripts/verify-model-parity.mjs, src/core/config.ts | task-005 | 5000 |
| task-007 | Implement --verify wiring the pre-committed gates | scripts/verify-model-parity.mjs, scripts/parity-gates.mjs | task-006, task-004 | 4500 |
| task-008 | Add report-only recall latency measurement to both harness modes | scripts/verify-model-parity.mjs, src/core/recall.ts | task-007 | 3500 |
| task-009 | Self-validate the harness: positive and negative control | scripts/verify-model-parity.mjs, parity-baseline.json | task-008 | 3500 |
| task-010 | Capture and commit the real pre-migration baseline | parity-baseline.json | task-009 | 2500 |
| task-011 | Add the mxbai-embed-large entry to llama-swap config.yaml | llama-swap/config.yaml, gating-preconditions.md | task-002, task-010 | 3000 |
| task-012 | Define the retrieval group with swap:false for co-residency | llama-swap/config.yaml, gating-preconditions.md | task-011 | 3000 |
| task-013 | Create src/core/llama-swap.ts readiness module | src/core/llama-swap.ts, src/core/config.ts | — | 8000 |
| task-014 | Point embedding config defaults at llama-swap | src/core/config.ts, extraction_models.yaml | task-011, task-013 | 3000 |
| task-015 | Migrate embeddings.ts response parsing and readiness delegation | src/core/embeddings.ts, memories.ts, search.ts, llama-swap.ts | task-014, task-013 | 9000 |
| task-016 | Delete ensureOllamaRunning and ollamaBaseUrl from embeddings.ts | src/core/embeddings.ts, gating-environment.md | task-015, task-001 | 2500 |
| task-017 | P1 parity verification: prove the cls pooling decision was right | verify-model-parity.mjs, parity-baseline.json | task-015, task-012 | 3000 |
| task-018 | P1 latency check under co-resident load | parity-baseline.json, verify-model-parity.mjs | task-017 | 2500 |
| task-019 | Retire the Ollama-hosted mxbai-embed-large residency | gating-environment.md | task-017, task-018 | 2000 |
| task-020 | Patch local-reranker-mcp/server.py for --port, load-before-bind and /health | server.py, gating-preconditions.md | task-002 | 4000 |
| task-021 | Add the jina-reranker entry to llama-swap config.yaml | llama-swap/config.yaml, gating-environment.md | task-020, task-001 | 3000 |
| task-022 | Append jina-reranker to the retrieval group | llama-swap/config.yaml | task-021 | 2000 |
| task-023 | Confirm llama-swap proxies /upstream/{id}/rerank verbatim | gating-preconditions.md | task-021 | 3000 |
| task-024 | Point reranker config defaults at the llama-swap upstream route | src/core/config.ts, extraction_models.yaml | task-023, task-014 | 3000 |
| task-025 | Migrate reranker.ts onto the shared readiness module | src/core/reranker.ts, recall.ts, llama-swap.ts | task-024, task-013 | 5500 |
| task-026 | P2 parity verification: rerank scores and ranking order | verify-model-parity.mjs, parity-baseline.json | task-025, task-022 | 3000 |
| task-027 | Confirm checkEndpoint absorbs the Python/ONNX cold start | gating-preconditions.md, server.py | task-026 | 3000 |
| task-028 | P2 latency check under full 5-model co-resident load | parity-baseline.json, verify-model-parity.mjs | task-026 | 2500 |
| task-029 | Retire the standalone server.py --http daemon | gating-preconditions.md | task-027, task-028 | 2000 |
| task-030 | Verify the mid-run cold-swap recovery path across both consumers | embeddings.ts, reranker.ts, llama-swap.ts | task-029 | 5000 |
| task-031 | Measure per-model and peak VRAM across the 5-model pool | vram-measurements.md, gating-environment.md | task-029 | 3500 |
| task-032 | Apply the reduction ladder if peak VRAM exceeds 85% of capacity | llama-swap/config.yaml, vram-measurements.md | task-031 | 3500 |
| task-033 | Record the 5-model VRAM budget as an ADR | _documents/decisions/adr-*.md, vram-measurements.md | task-031, task-032 | 4000 |
| task-034 | Purge manual ollama serve and server.py steps from ops docs | CLAUDE.md, README.md, file-map.md, gating-environment.md | task-019, task-029 | 4000 |
| task-035 | Mark FEAT-20260805151848-2a implemented | _documents/features.md | task-033, task-034 | 2500 |

## Notable planner findings (see impl-spec.md §5.1-5.2)

1. `ensureEmbeddingModelReady()`'s documented `Promise<void>` return type is wrong against the live call
   site in `src/core/memories.ts:220-249`, which branches on `!ready` — as written this would make
   embedding silently no-op behind a benign-looking warning. task-015 corrects this plus an
   `embedded > 0` acceptance check.
2. `src/core/search.ts` (`hybridSearch`, `hybridSearchMemories`) are live `generateEmbedding` consumers
   missing from both design.md and architecture.md — a fifth call site against the documented four.
   `rerank`'s claimed caller at `recall.ts:201` returned zero inbound edges on inspection; task-025
   verifies this by inspection rather than trusting either source.

## Test scope (per user constraint: no tests on config/glue work)

Exactly one test file: `tests/parity-gates.test.ts` (task-003 red → task-004 green), plus a negative-control
task (task-009) proving the parity gate fails on deliberately corrupted input. All config.yaml edits,
endpoint/parsing swaps, and the `server.py` CLI patch are low-risk and untested by design — verified in
situ by task-023 and task-027 instead.

## Open Questions resolved as gating tasks

The architecture doc's three "must be resolved before /plan runs" items are not blockers — they're
task-001 (GPU/VRAM, FastEmbed execution provider, Ollama dependents) and task-002 (config.yaml group
structure, server.py write access). task-020 carries a VENDOR-LAUNCHER fallback inline in case
`server.py` turns out to be read-only, so the task graph shape doesn't change either way.
