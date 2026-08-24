# Implementation Spec: Local model co-residency for nexus's reranker + embedder

FEAT-20260805151848-2a
Design: `.flow/tdd/model-coresidency-20260821-1219/design.md`
Architecture: `.flow/tdd/model-coresidency-20260821-1219/architecture.md`
Branch: `feature/model-coresidency`

---

## 1. Implementation approach

This is a transport + process-lifecycle migration executed as four sequential cutover
phases behind one irreversible gate. The gate is the parity baseline: once either old
transport is retired, the pre-migration numbers can never be recaptured. Everything in
P0 exists to make that baseline trustworthy before a single config byte changes.

Four working principles drive the task breakdown:

**Build the safety net first, and prove it has teeth.** The migration's dominant risk is
not "it breaks" — a broken endpoint fails loudly on the first call. The risk is
`--pooling cls` vs `mean` producing well-formed, correctly-shaped, 1024-dim,
semantically-degraded vectors that get written into `memories_vec` and silently poison
recall quality forever. No type check, HTTP status, or smoke test catches that. Only a
cosine comparison against a pre-migration baseline does. Therefore `scripts/parity-gates.mjs`
is written test-first, and the harness gets an explicit **negative control** (task-009):
feed it a deliberately perturbed baseline and confirm it exits non-zero. A gate that
always passes is strictly worse than no gate, because it manufactures false confidence
at exactly the moment the operator stops looking.

**Split the gate math away from the I/O.** `scripts/verify-model-parity.mjs` talks to live
models; its correctness cannot be unit-tested without mocking the very thing under test.
So the pure comparison functions (cosine, dim check, score delta, order equality) live in
a separate `scripts/parity-gates.mjs` with the thresholds as exported constants. That is a
two-file split, not an abstraction layer — the boundary is drawn exactly where testability
requires it and nowhere else, consistent with the project's flat-codebase rule.

**Resolve the three Open Questions as executable gating tasks, not as blocking prose.**
Architecture.md's Open Questions section says the planner fails if they are ambiguous. They
are not ambiguous — they are *unmeasured*. Each is a read-only probe taking under a minute,
so they become task-001 and task-002, and every downstream task that consumes an answer
names its gating task as a dependency:

| Open Question | Resolved by | Consumed by |
| --- | --- | --- |
| GPU model + total VRAM | task-001 | task-032 (reduction ladder threshold), task-033 (ADR budget table) |
| FastEmbed CPU EP vs CUDA EP | task-001 | task-021 (reranker TTL: `0` vs `900`, per D-009) |
| Anything else depends on Ollama? | task-001 | task-016 (delete `ensureOllamaRunning` outright vs unreference), task-034 (ops docs) |
| May `server.py` be modified/committed? | task-002 | task-020 (in-place patch vs vendored launcher fallback) |
| Current `config.yaml` group structure | task-002 | task-011, task-012 (D-010 — the highest-risk unknown) |

task-020 carries its own fallback branch inline: if task-002 reports the cloned repo is
read-only or upstream-tracked, the patch becomes a thin vendored launcher inside nexus that
imports the upstream module and re-serves it on `--port`. The task graph does not change
shape; only that task's body does.

**Retirement trails verification, never leads it.** Each old transport is killed only after
its replacement has passed both the parity gate and the latency check (task-019 after
017+018; task-029 after 027+028). This is how D-001's "single end state, no dual path" is
reached without ever opening a window where neither path works.

### Deliberate deviation from architecture.md

Architecture.md declares `ensureEmbeddingModelReady(): Promise<void>` and states "SIGNATURES
UNCHANGED (4 call sites keep compiling untouched)". Both claims are wrong against the current
code, and following them literally introduces a silent, total outage of the embedding path.
See §5.1. The spec overrides the architecture doc here; task-015 encodes the correction.

---

## 2. Constraint register (D-###)

Derived from design.md `## Constraints` (D-001..D-005) and architecture.md `## Decisions`
(D-006..D-014). Referenced by ID in every task.

| ID | Constraint |
| --- | --- |
| D-001 | Single end state, no dual path. Ollama-hosted `mxbai-embed-large` and the standalone reranker daemon are removed once the llama-swap path is verified. No permanent dual-provider config. |
| D-002 | No regression on `nexus_recall` latency or on embedding/rerank output (scores, ranking) vs. today's baseline. |
| D-003 | No tests unless genuinely useful. Glue/config work defaults to no new test files. |
| D-004 | Embedding and reranking *models* must not change — same weights, same output contract. |
| D-005 | `RERANKER_ENABLED` / `RERANKER_ENDPOINT` / `RERANKER_THRESHOLD` / `RERANKER_TIMEOUT_MS` env surface and `extraction_models.yaml` structure stay recognizable. Transport change under the same config keys, not a new schema. |
| D-006 | `mxbai-embed-large` uses `--pooling cls --embd-normalize 2 -c 512 --ubatch-size 512 -ngl 999`, set explicitly, never inherited from GGUF metadata. |
| D-007 | Readiness is two-tier: pool liveness `GET {base}/v1/models` (loads nothing) + model-level warmup on the model's own route. Upstream-process readiness delegated to llama-swap `checkEndpoint: /health`. |
| D-008 | Nexus writes its own `src/core/llama-swap.ts`. uber-db's `src/llama-swap-client.ts` is read-only structural reference — no cross-repo import, no shared package. It replaces (deletes) both bespoke spawn helpers; net module count goes down by one. |
| D-009 | Reranker TTL conditional on execution provider: CPU EP → `ttl: 0`; CUDA EP → `ttl: 900`. `RERANKER_TIMEOUT_MS` stays `10000` either way. |
| D-010 | Co-residency enforced by an explicit `retrieval` group with `swap: false` containing all four embed/rerank models; `phi-4-mini` stays outside it. Existing group structure must be read before editing. |
| D-011 | VRAM budget is measured, not estimated. If peak > 85% of card capacity, apply the fixed ladder: (1) mxbai `-c 512`, (2) jina → CPU EP, (3) reduce `phi-4-mini` offload. Nexus's latency path is protected before uber-db's throughput path. |
| D-012 | Cutover order is P0 baseline → P1 embedder → P2 reranker → P3 VRAM/ADR/docs. The baseline strictly precedes every config edit. |
| D-013 | `config.yaml` edits are additive only. uber-db's `phi-4-mini` / `bge-reranker-v2-m3` / `embeddinggemma` entries are not modified. |
| D-014 | Parity gates are pre-committed, no run-time judgement: embedding `cosine >= 0.9990` and `dim === 1024`; rerank `\|Δscore\| <= 1e-3` AND identical ranking order; latency is report-only. |

---

## 3. Build order and dependencies per component

### Phase G — gating probes (task-001, task-002)

Both are read-only, write to separate findings files, and have zero dependencies — they run
in parallel and unblock everything else. Nothing in P1 or later starts before its
corresponding answer lands.

### Phase P0 — parity harness + baseline (task-003 … task-010)

| Component | Build order | Depends on |
| --- | --- | --- |
| `tests/parity-gates.test.ts` | 1st — TDD red. Defines the gate contract before any implementation exists. | — |
| `scripts/parity-gates.mjs` | 2nd — implement to green. Pure functions, no I/O, thresholds as exported consts. | task-003 |
| `scripts/verify-model-parity.mjs` | 3rd–6th — built incrementally: CLI skeleton + fixture corpus → `--capture` → `--verify` → latency. | task-005 chain |
| harness self-validation | 7th — positive + negative control against the still-live old transport. | task-008 |
| `parity-baseline.json` | 8th — the irreversible milestone. | task-009 |

task-006, task-007 and task-008 all edit `scripts/verify-model-parity.mjs`, so they are
chained rather than presented as parallel siblings. The graph is honest about the shared
file; pretending they parallelise would produce three conflicting edits.

`src/core/llama-swap.ts` (task-013) has **no dependency on P0** and is deliberately scheduled
in parallel with it. It is a new, unreferenced module until task-015 wires it in, so building
it early violates neither D-012 (which constrains *config edits*, not dead code) nor the
baseline's integrity.

### Phase P1 — embedder (task-011 … task-019)

```text
task-002 ─┬─> task-011 (config.yaml entry) ──> task-012 (retrieval group)
          └─> task-013 (llama-swap.ts) ─┬─> task-014 (config.ts + yaml defaults)
task-010 ─────> task-011                └─> task-015 (embeddings.ts parse + delegate)
                                             task-015 ──> task-016 (delete ensureOllamaRunning)
                                             task-015 + task-012 ──> task-017 (parity verify)
                                             task-017 ──> task-018 (latency) ──> task-019 (retire Ollama)
```

Ordering rationale: the `config.yaml` entry must exist before `config.ts` points at it,
otherwise the first `--verify` fails for a reason unrelated to pooling and burns the
diagnostic signal. The `retrieval` group (task-012) must be in place before task-017,
because a verification run in a serialising default group measures eviction latency rather
than model quality.

### Phase P2 — reranker (task-020 … task-029)

```text
task-002 ──> task-020 (server.py patch) ──> task-021 (config.yaml entry, TTL from task-001)
                                             ├─> task-022 (append jina to retrieval group)
                                             └─> task-023 (confirm /upstream passthrough)
task-023 + task-014 ──> task-024 (config.ts + yaml reranker block)
task-024 + task-013 ──> task-025 (reranker.ts delegate)
task-025 + task-022 ──> task-026 (parity verify) ─┬─> task-027 (cold-start absorption)
                                                  └─> task-028 (latency)
task-027 + task-028 ──> task-029 (retire daemon)
```

task-023 is placed **before** any nexus-side code change. Architecture.md's addressing
contract assumes llama-swap forwards `/upstream/{id}/rerank` verbatim to a non-`llama-server`
upstream on a non-OpenAI route — expected, but explicitly unconfirmed. Confirming it costs
one curl; discovering it is false *after* `config.ts` and `reranker.ts` are rewritten costs
a rollback of both.

task-024 shares `src/core/config.ts` and `extraction_models.yaml` with task-014, hence the
cross-phase dependency edge.

### Phase P3 — failure path, VRAM, docs (task-030 … task-035)

task-030 (mid-run cold swap) runs first because it is the only phase that can exercise the
retry-with-`force` arm across *both* migrated consumers. task-031 → task-032 → task-033 is
the measure → remediate → record chain. task-034 depends on both retirements (task-019 and
task-029) since it removes both manual startup steps. task-035 closes the feature record.

---

## 4. Test strategy per component

Governed by D-003 and the explicit scoping instruction: tests are added at exactly one
place, and glue/config/migration work is verified in situ rather than by new test files.

| Component | Strategy | Rationale |
| --- | --- | --- |
| `scripts/parity-gates.mjs` | **Unit tests, mandatory, TDD (test-first).** `tests/parity-gates.test.ts`. | The only load-bearing test surface in the feature. Pure functions with no I/O, so they are cheap and deterministic to test. A gate that passes vacuously is undetectable at run time and would let pooling corruption through unchallenged into `memories_vec`. Tests must include negative cases: a mean-vs-cls-magnitude perturbation must drop cosine below `0.9990`; a swapped ranking pair must fail order equality; a `1e-2` score delta must fail while `1e-4` passes. |
| `scripts/verify-model-parity.mjs` | **No unit tests. Validated end-to-end by task-009** (positive control: capture→verify on unchanged transport must pass with cosine ≈ 1.0; negative control: perturbed baseline must exit non-zero). | It is I/O against live models. Mocking the HTTP layer would test the mock, not the transport-parity property the harness exists to assert. The self-validation run against the still-live old transport is a stronger check than any unit test of this file could be. |
| `src/core/llama-swap.ts` | **No new tests.** Verified in situ by task-017, task-026, task-030. | Process lifecycle glue (D-003, D-008). Its behaviour is spawn/poll against a live proxy; a mocked test would assert the mock's timing model. task-030 exercises the one genuinely novel branch (retry with `force: true`). |
| `src/core/config.ts` + `extraction_models.yaml` | **None.** | Default-value swaps under unchanged keys (D-005). Zero branching. Explicitly out of scope per the design's Non-goals. |
| `C:\Fran\tools\llama-swap\config.yaml` | **None.** | External YAML. Correctness is proven by the parity gates, not by a test of the config file. |
| `src/core/embeddings.ts` | **No new test file, but one mandatory acceptance step inside task-015**: run the `embedUnindexedMemories` path once and assert `embedded > 0`. | The response-parse swap fails loudly. The *contract* change does not — see §5.1. This is precisely the "branching bug class that is easy to hit silently" carve-out in D-003, and it is discharged by a targeted one-command check rather than a new test file. |
| `src/core/reranker.ts` | **None.** | Request body, response parse and the sigmoid-normalised score contract are untouched (D-004). Any drift is caught by task-026's `\|Δscore\| <= 1e-3` + order gates, which is a stricter assertion than a unit test would make. |
| `local-reranker-mcp/server.py` | **None.** Verified by task-023 (passthrough) and task-027 (cold-start absorption inside `RERANKER_TIMEOUT_MS`). | Three-line CLI/ordering patch in a separate cloned repo, explicitly scoped as glue. Its one load-bearing property — model construction *above* the bind — is observable behaviourally: `/health` must refuse connections before the ONNX session is ready, and task-027 is the assertion of that. |
| ADR / ops docs / feature record | **None.** | Documentation. |

---

## 5. Edge cases and error handling per component

### 5.1 `src/core/embeddings.ts` — the silent-outage landmine

Architecture.md specifies `export async function ensureEmbeddingModelReady(): Promise<void>`
and asserts signatures are unchanged. Symbol-graph grounding contradicts this. The live call
site in `src/core/memories.ts:embedUnindexedMemories` (lines 220–249) is:

```ts
const ready = await ensureEmbeddingModelReady();
if (!ready) {
  console.warn('[embedUnindexedMemories] embedding model unavailable, skipping');
  return { embedded: 0, skipped: rows.length };
}
```

If an implementer follows architecture.md literally and makes the function return `void`,
`ready` is `undefined`, `!ready` is always `true`, and **every memory is skipped on every
run, forever, with a warning that reads exactly like a legitimate model-unavailable
condition.** It type-checks. It runs. It emits no error. Embedding simply stops.

Handling: task-015 must preserve a truthy/falsy return contract (`Promise<boolean>`), and
`src/core/memories.ts` is included in that task's file list as required reading so the
contract is visible at implementation time. The acceptance step (`embedded > 0`) is the
backstop.

### 5.2 Blast radius under-enumeration

Architecture.md names four `generateEmbedding` call sites. The symbol graph shows the
consumers are `src/core/recall.ts:recallByQuery`, `src/indexer/indexer.ts:embedUnindexed`,
`src/core/search.ts:hybridSearch`, `src/core/search.ts:hybridSearchMemories`, plus
`src/core/memories.ts:embedUnindexedMemories` which takes `generateEmbedding` as a **default
parameter value** — a fifth reference the doc does not mention. Transitively:
`src/capture/prompt-runner.ts:main` and `src/indexer/indexer.ts:runFullIndex`.

`src/core/search.ts` is not mentioned anywhere in design.md or architecture.md but is a live
consumer of the embedding path. The signature is genuinely unchanged so no edit is required,
but both hybrid-search entry points are behaviourally affected by the transport swap and by
any pooling error. Task-015 lists `src/core/search.ts` as read-only context; task-017's
parity gate is what actually protects it.

`ensureOllamaRunning` has exactly one inbound caller (`ensureEmbeddingModelReady`, same
file), so its deletion is contained — task-016 is genuinely low blast radius.

`rerank` returned **no inbound edges** in the symbol graph, against architecture.md's stated
`doRerank` caller at `src/core/recall.ts:201`. Most likely `doRerank` is a nested local
function the indexer did not surface. Treat the reranker's blast radius as narrow and
confined to `recall.ts`, but task-025 must confirm the call site by inspection rather than
trusting either source.

### 5.3 Parity harness

- **Baseline missing on `--verify`** → exit non-zero with an explicit "run `--capture` first"
  message. Never treat an absent baseline as a pass.
- **Dimension mismatch** → fail before computing cosine. A dim change is a different failure
  class than a geometry shift and must be reported as such.
- **Zero vector / NaN** → cosine is undefined; fail explicitly rather than propagating NaN
  through a `>=` comparison, which silently evaluates false and produces a correct-looking
  failure for the wrong reason.
- **Old transport already down at `--capture` time** → hard fail. A baseline captured against
  the new transport is worthless and indistinguishable from a valid one once written.
- **Fixture corpus** must contain one input ≥1200 chars (exercises the `text.slice(0,1200)`
  truncation boundary) and one non-ASCII input (jina is the *multilingual* variant; a
  tokenizer difference would otherwise go unmeasured).
- **Floating-point**: compare in float64 after reading, but capture what the transport
  actually returns. Do not round-trip through a lossy format.

### 5.4 llama-swap client

- **Proxy not running** → spawn, then poll `/v1/models` within `budgetMs` (default 60_000).
  On expiry resolve `false`; callers null-degrade. Never throw (D-008's stated contract).
- **Memoisation vs cold swap** → the per-model memo makes the steady-state path a no-op, but
  it must be bypassable via `force: true`, otherwise a mid-run TTL eviction is permanently
  invisible to the client and every subsequent call fails against a stale assumption of
  warmth.
- **Warmup fails but proxy is up** → resolve `false`. A live proxy with a dead model is not
  ready, and returning `true` here converts a clean degrade into a per-call timeout storm.
- **Concurrent callers** → the memo must be promise-valued, not boolean-valued, so two
  simultaneous first calls do not both spawn llama-swap.

### 5.5 Cold-swap failure mode (new, task-030)

TTL expiry between two calls is a failure mode that did not exist before this migration —
the old reranker daemon never idle-unloaded at all. Sequence: non-2xx or timeout → sleep 3s
→ `ensureLlamaSwapReady(..., {force:true})` → re-issue once → on second failure return `null`
and warn **once** with endpoint + model id. Behaviourally identical to today's "daemon not
running" degrade (FTS-only search, unranked recall). The warn-once discipline matters: a
per-call warning on a cold pool floods the capture path's logs.

### 5.6 Reranker upstream

- **`/health` before model load** → must refuse the connection, not return 200. A premature
  200 defeats the entire purpose of `checkEndpoint` and hands the Python/ONNX cold start
  straight to nexus's 10s `RERANKER_TIMEOUT_MS` (D-009).
- **`ttl: 0` on CPU EP** → confirm llama-swap treats `0` as "never unload" and not as
  "unload immediately". A misread here inverts the decision and puts a Python respawn on the
  user-facing recall path.
- **Port collision** → `${PORT}` is llama-swap-assigned; the patched `server.py` must not
  fall back to `8931` when `--port` is present, or two instances can bind the same socket
  during the P2 overlap window before task-029 retires the old daemon.

### 5.7 Shared `config.yaml`

- **Additive only** (D-013). uber-db's three entries are read and left byte-identical.
- **Group structure is the highest-risk unknown** (D-010). If uber-db's entries currently sit
  in llama-swap's default serialising group, adding nexus's two makes every recall's latency
  a function of evicting `phi-4-mini` — which is the exact success criterion AC-2 inverted.
  task-002 reads the current structure; task-012 acts on it.
- **YAML edit breaks the pool for both repos.** Validate the file parses and all five models
  list via `/v1/models` before proceeding past task-012 and task-022.
- **`extraction_models.yaml` overrides `config.ts` defaults.** Changing the TS default alone
  leaves the old endpoint live if the YAML still names it. Both must move together, which is
  why task-014 and task-024 each touch both files.

### 5.8 VRAM measurement

- **Measure, never estimate** (D-011). Sample `nvidia-smi --query-gpu=memory.used
  --format=csv,noheader` between sequential `/upstream/{id}` warmups, then all-warm for peak.
- **Non-nexus GPU consumers** may be resident during measurement and inflate the reading.
  Record a floor sample with nothing warm and subtract it.
- **Peak > 85% capacity** → apply the ladder in its pre-committed order without renegotiation.
  The ladder exists precisely so this is not a mid-cutover debate.

---

## 6. Rollback posture

Every phase is independently revertible until its retirement task runs:

- P1 revert = restore `config.ts` + `extraction_models.yaml` embedding defaults, restart Ollama.
  Valid until task-019.
- P2 revert = restore reranker defaults, relaunch `python server.py --http`. Valid until task-029.
- After task-019 / task-029 the revert is re-provisioning the old process, not a config flip.
  This is intentional (D-001) and is why both retirements sit behind two independent green
  signals (parity + latency) rather than one.
