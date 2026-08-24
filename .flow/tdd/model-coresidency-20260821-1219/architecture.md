# Architecture: Local model co-residency for nexus's reranker + embedder

Design source: `.flow/tdd/model-coresidency-20260821-1219/design.md` (FEAT-20260805151848-2a)

Scope note: this is a transport + process-lifecycle migration. No new abstraction
layers, no provider registry, no dual path. Net module count in nexus goes **down**
by one (two bespoke spawn helpers replaced by one shared readiness module).

## Components

### llama-swap pool config (external, shared with uber-db)

**Responsibility:** Owns the single VRAM-arbitrated process pool — which models exist, how they are launched, how long they stay resident, and which may be co-resident.

**Interface:**

```yaml
# C:\Fran\tools\llama-swap\config.yaml  — additive only; uber-db's 3 entries unchanged
models:
  mxbai-embed-large:
    cmd: >
      llama-server.exe --port ${PORT} -m <path>/mxbai-embed-large-v1.<quant>.gguf
      --embedding --pooling cls --embd-normalize 2
      -c 512 --ubatch-size 512 -ngl 999
    ttl: 300
    # checkEndpoint defaults to /health (llama-server provides it)

  jina-reranker-v2-base-multilingual:
    cmd: python <local-reranker-mcp>/server.py --http --port ${PORT}
    checkEndpoint: /health          # requires the server.py patch below
    ttl: <see Decision "Reranker TTL">

groups:
  # Guarantees no embed/rerank call ever pays for evicting another embed/rerank model.
  retrieval:
    swap: false                     # members may be resident simultaneously
    members: [embeddinggemma, mxbai-embed-large, bge-reranker-v2-m3, jina-reranker-v2-base-multilingual]
  # phi-4-mini stays in its own group so a generation run and a recall never evict each other.
```

Addressing contract consumed by nexus:

- OpenAI-compatible route, model selected by request body: `POST {base}/v1/embeddings` with `{"model": "mxbai-embed-large", ...}`
- Non-OpenAI route, model selected by path prefix: `POST {base}/upstream/jina-reranker-v2-base-multilingual/rerank`
- Pool liveness (loads nothing): `GET {base}/v1/models`

### src/core/llama-swap.ts (new)

**Responsibility:** Ensures the llama-swap proxy is up and a named model is warm, for both nexus consumers — and nothing else.

**Interface:**

```ts
// Public API
export function llamaSwapBase(): string;                       // from cfg endpoint, e.g. http://localhost:8091

/** Ping proxy -> spawn llama-swap if absent -> poll /v1/models -> warm `model`.
 *  Memoised per model per process; `force` re-runs after a mid-run cold-swap failure.
 *  Resolves false on unrecoverable failure — callers null-degrade, never throw. */
export async function ensureLlamaSwapReady(
  model: string,
  warmup: () => Promise<boolean>,
  opts?: { force?: boolean; budgetMs?: number },   // budgetMs default 60_000
): Promise<boolean>;
```

Replaces (deletes) `embeddings.ts:ensureOllamaRunning` and `reranker.ts:ensureRerankerRunning`.
Shape is copied read-only from uber-db `src/llama-swap-client.ts` (`llamaSwapBase` / `listenAddr` /
`warmupModel` / `ensureLlamaSwapReady`); no cross-repo import, no shared package.

### src/core/config.ts (modified)

**Responsibility:** Keeps resolving the same env-var and `extraction_models.yaml` keys it does today, with llama-swap URLs as the defaults.

**Interface:**

```ts
// Public API — SHAPE UNCHANGED. Only default values + `provider` literal change.
getNexusConfig().embedding: { provider: 'llama-swap'; model: string; endpoint: string; timeout_ms: number }
getNexusConfig().reranker:  { enabled: boolean; model: string; endpoint: string; threshold: number; timeout_ms: number }
```

- `embedding.endpoint` default: `http://127.0.0.1:11434/api/embed` → `http://127.0.0.1:8091/v1/embeddings`
- `reranker.endpoint` default (`RERANKER_ENDPOINT`): `http://127.0.0.1:8931/rerank` → `http://127.0.0.1:8091/upstream/jina-reranker-v2-base-multilingual/rerank`
- `RERANKER_ENABLED` / `RERANKER_THRESHOLD` / `RERANKER_TIMEOUT_MS` untouched (values and semantics)
- `reranker.model` is added only if not already present — `ensureLlamaSwapReady` needs the model id, and parsing it back out of the URL is worse

### src/core/embeddings.ts (modified)

**Responsibility:** Turns text into a 1024-dim Float32Array via llama-swap, degrading to `null` rather than throwing.

**Interface:**

```ts
// Public API — SIGNATURES UNCHANGED (4 call sites keep compiling untouched)
export async function generateEmbedding(text: string): Promise<Float32Array | null>;
export async function ensureEmbeddingModelReady(): Promise<void>;
```

Internal changes only:

- response parse `{ embeddings: number[][] }` → `{ data: [{ embedding: number[] }] }` (straight swap, not a branch)
- request body gains nothing; `{ model, input }` is already OpenAI-shaped
- `ensureEmbeddingModelReady` delegates to `ensureLlamaSwapReady('mxbai-embed-large', warmupEmbed)`
- the existing HTTP-500 → sleep 3s → retry-once loop is retained and repurposed: it is now the mid-run cold-swap recovery path, and sets `force: true` on the retry

### src/core/reranker.ts (modified)

**Responsibility:** Scores candidate documents against a query via llama-swap-proxied jina, degrading to `null` rather than throwing.

**Interface:**

```ts
// Public API — SIGNATURE UNCHANGED
export async function rerank(query: string, documents: string[], threshold?: number): Promise<RerankResult[] | null>;
export interface RerankResult { index: number; score: number }
```

Internal changes only: `ensureRerankerRunning()` (spawn `python server.py --http`, poll 8931)
is deleted; `rerank()` calls `ensureLlamaSwapReady(cfg.model, warmupRerank)`. Request body,
response parse, and the sigmoid-normalised score contract are untouched — llama-swap forwards
the `/rerank` path and payload verbatim.

### local-reranker-mcp/server.py (modified, separate repo)

**Responsibility:** Serves `/rerank` on a caller-assigned port and does not accept traffic before the model is loaded.

**Interface:**

```python
# CLI:  python server.py --http --port <int>     # --port replaces the hardcoded 8931 default
# HTTP: POST /rerank   {query, documents, threshold} -> [{index, score, document?}]   (unchanged)
#       GET  /health   -> 200 once the FastEmbed model is loaded, connection-refused before
```

Three-line change set: add `--port` argparse, move FastEmbed model construction *above* the
bind in `_run_http()`, add `/health`. Load-before-bind is load-bearing: llama-swap's
`checkEndpoint` gate is what absorbs the Python/ONNX cold start so `RERANKER_TIMEOUT_MS`
(10s) never sees it.

### scripts/verify-model-parity.mjs (new, permanent)

**Responsibility:** Captures a pre-migration baseline and asserts post-migration embedding vectors and rerank scores still match it.

**Interface:**

```bash
node scripts/verify-model-parity.mjs --capture   # writes baseline fixture; run BEFORE any config edit
node scripts/verify-model-parity.mjs --verify    # exits non-zero on drift
```

```ts
// Gates (pre-committed, no judgement call at run time)
embedding: cosine(baseline_i, current_i) >= 0.9990 for every fixture input, and dim === 1024
rerank:    |score_i - baseline_i| <= 1e-3 AND ranking order identical
latency:   p50/p95 of recallByQuery recorded both sides; report-only, human reads it
```

This is the one new file that earns its keep under "no tests unless genuinely useful": a wrong
`--pooling` value produces well-formed, correctly-shaped, semantically-degraded vectors that no
type check, HTTP status, or smoke test can catch, and the damage is written into `memories_vec`.

---

## Data Flow

### nexus_recall (the latency-sensitive path — `recallByQuery`, src/core/recall.ts:180)

1. `recallByQuery` calls `generateEmbedding(query)`
2. `generateEmbedding` → `ensureLlamaSwapReady('mxbai-embed-large', ...)` (memoised: one `/v1/models` ping per process, then a no-op)
3. `generateEmbedding` POSTs `{model, input}` to `{base}/v1/embeddings`; llama-swap routes by body `model`, loading it if cold
4. llama-swap returns `{object:'list', data:[{embedding:[…1024]}]}` → `Float32Array`
5. `recallByQuery` runs FTS + sqlite-vec, fuses via `rrfFuse`, then `doRerank` (recall.ts:201)
6. `rerank` → `ensureLlamaSwapReady('jina-reranker-v2-base-multilingual', ...)`
7. `rerank` POSTs `{query, documents, threshold}` to `{base}/upstream/jina-reranker-v2-base-multilingual/rerank`; llama-swap strips the `/upstream/{model}` prefix and proxies `/rerank` verbatim to the Python upstream
8. Scores return unchanged; `recallByQuery` applies `threshold` and the token budget as today

### Indexing / capture embedding (`embedUnindexed`, `embedUnindexedMemories`)

1. Caller invokes `ensureEmbeddingModelReady()` once up front
2. → `ensureLlamaSwapReady` performs ping → spawn-if-absent → poll `/v1/models` → warmup embed (budget 60s)
3. Caller loops `generateEmbedding` per row; the warm model is held resident by the `retrieval` group's `swap:false` and its own TTL
4. Any `null` return is skipped and retried on the next run, exactly as today

### Mid-run cold swap (new failure mode, must be handled)

1. Model was warm; TTL expires (or another group member forces a reload) between calls
2. Next `generateEmbedding` / `rerank` gets a non-2xx or a timeout
3. Existing retry arm fires: sleep 3s, call `ensureLlamaSwapReady(..., {force:true})`, re-issue once
4. Second failure → `null`, warn once with the endpoint + model id, caller degrades (FTS-only search / unranked recall) — identical to today's "daemon not running" behaviour

### Cutover verification (per phase)

1. `--capture` baseline while the *old* transport is still live (irreversible if skipped)
2. Edit `config.yaml`, restart llama-swap, warm the new entry
3. `--verify` → cosine/score/order gates
4. Measure recall latency with at least one non-nexus model recently active (`phi-4-mini`), compare to baseline
5. Only then retire the old process

---

## Storage

### C:\Fran\tools\llama-swap\config.yaml (shared, external)

```yaml
models.<id>.cmd: string           # ${PORT} substituted by llama-swap
models.<id>.ttl: int              # seconds idle before unload; 0 = never
models.<id>.checkEndpoint: string # readiness path llama-swap polls before proxying; /health
groups.<name>.swap: bool          # false = members co-resident
groups.<name>.members: string[]
```

### extraction_models.yaml (nexus, keys unchanged)

```yaml
embedding:
  provider: llama-swap                                    # was: ollama
  model: mxbai-embed-large
  endpoint: http://127.0.0.1:8091/v1/embeddings           # was: .../api/embed
  timeout_ms: <unchanged>
reranker:
  enabled: <unchanged>
  model: jina-reranker-v2-base-multilingual               # added (needed for path addressing)
  endpoint: http://127.0.0.1:8091/upstream/jina-reranker-v2-base-multilingual/rerank
  threshold: <unchanged>
  timeout_ms: <unchanged>                                 # stays 10000
```

### .flow/tdd/model-coresidency-20260821-1219/parity-baseline.json

```jsonc
{
  "captured_at": "ISO-8601",
  "embedding": {
    "model": "mxbai-embed-large", "transport": "ollama",
    "cases": [{ "input": "…", "dim": 1024, "vector": [/* float32 */] }]
  },
  "reranker": {
    "model": "jina-reranker-v2-base-multilingual", "transport": "standalone-8931",
    "cases": [{ "query": "…", "documents": ["…"], "scores": [0.0], "order": [0] }]
  },
  "latency": { "recall_p50_ms": 0, "recall_p95_ms": 0, "n": 0 }
}
```

Fixture inputs: ~20 strings drawn from real memory bodies, including one ≥1200 chars (exercises
the `text.slice(0,1200)` truncation) and one non-ASCII (jina is the *multilingual* variant).

### VRAM budget record (goal #3 deliverable)

Written via the `add-adr` skill per the doc-maintenance protocol — never hand-edited into
`_documents/architecture.md`.

```text
per-model: id | quant | ctx | ngl | measured_VRAM_MB | ttl_s | group
peak_resident_MB: <measured with all 5 warm>
card_capacity_MB: <nvidia-smi>
headroom_pct: <derived>
```

Measurement method: load sequentially via `/upstream/{id}` warmups, sampling
`nvidia-smi --query-gpu=memory.used --format=csv,noheader` between each, then all-warm for peak.

---

## Decisions

### Pooling for mxbai-embed-large is `cls`, not `mean`

**Decision:** `--pooling cls` with `--embd-normalize 2` (L2). Set explicitly, not inherited from GGUF metadata.

**Alternatives:** `--pooling mean` (copying embeddinggemma's flags, as the design's strawman suggests); trusting the GGUF's embedded pooling type.

**Rationale:** `mxbai-embed-large-v1` is a BERT-large encoder whose Sentence-Transformers pooling config sets CLS-token pooling; mean-pooling it yields a valid 1024-dim vector with badly shifted geometry — the exact silent-corruption class the design flags. Copying embeddinggemma's `mean` would be wrong. L2 normalisation is stated explicitly because sqlite-vec cosine and the existing corpus both assume unit vectors and Ollama normalised for us. `-c 512` matches both BERT's native max and `generateEmbedding`'s 1200-char slice; `--ubatch-size 512` is required because llama.cpp rejects pooled embedding requests where `n_ubatch < n_tokens`. The `--verify` cosine gate (≥0.9990) is what actually proves this, and it fails loudly (~0.7–0.9) if pooling is wrong.

### Readiness = pool-level HTTP probe + model-level warmup, no OpenAI route required

**Decision:** Two tiers. Liveness: `GET {base}/v1/models` — served by llama-swap itself, loads nothing, works identically for OpenAI and non-OpenAI upstreams. Model warmth: a real minimal request on that model's own route (`/v1/embeddings` for mxbai, `/upstream/{id}/rerank` with one document for jina). Upstream-process readiness is delegated to llama-swap's `checkEndpoint`.

**Alternatives:** Bare TCP connect to 8091; `checkEndpoint: none` for the reranker; a nexus-side sleep-and-hope.

**Rationale:** A TCP check proves the proxy is up but says nothing about whether the model behind a lazy route is loaded — and for the Python upstream, "port open" and "ONNX session ready" are seconds apart. `checkEndpoint: none` would let llama-swap forward the very first `/rerank` into a cold process and blow the 10s `RERANKER_TIMEOUT_MS`. Adding `/health` + load-before-bind to `server.py` is a three-line change that moves the cold start into llama-swap's own (generous) readiness wait instead of nexus's request timeout — which is why `RERANKER_TIMEOUT_MS` needs no retuning, satisfying the non-goal.

### Nexus writes its own llama-swap client; uber-db's is reference only

**Decision:** New `src/core/llama-swap.ts` in nexus (~60 lines), structurally modelled on uber-db's `src/llama-swap-client.ts` (`llamaSwapBase`, `listenAddr`, `warmupModel`, `ensureLlamaSwapReady`) but not imported from it. One module, shared by both consumers.

**Alternatives:** Import across repos / extract a shared npm package; duplicate the spawn logic inside both `embeddings.ts` and `reranker.ts`; skip the wrapper and let llama-swap's laziness handle everything.

**Rationale:** Separate repos with no workspace linkage — a shared package is real infrastructure for ~60 lines and would couple two independently-versioned tools. Duplicating into both consumers is worse: nexus already has two near-identical spawn helpers (`ensureOllamaRunning`, `ensureRerankerRunning`) and this migration's whole point is collapsing them. Skipping the wrapper entirely fails because llama-swap may itself not be running, and a lazy first-load can exceed the per-call timeout. Net effect is a *reduction*: two bespoke helpers out, one shared helper in — consistent with "no new abstraction layers".

### Reranker TTL is conditional on its execution provider

**Decision:** Determine whether FastEmbed runs the ONNX session on the CPU EP or the CUDA EP, then: **CPU EP → `ttl: 0`** (never idle-unload); **CUDA EP → `ttl: 900`**. Either way `RERANKER_TIMEOUT_MS` stays 10000.

**Alternatives:** `ttl: 300` to match uber-db's entries; `ttl: 0` unconditionally; raising `RERANKER_TIMEOUT_MS`.

**Rationale:** TTL exists to arbitrate VRAM. If the reranker is CPU-ONNX it occupies zero VRAM, so unloading it buys nothing and costs a Python + ONNX cold start on the user-facing recall path — `ttl: 0` keeps llama-swap owning lifecycle and port assignment while preserving today's always-resident latency profile. If it is on CUDA it must participate in the budget, but a Python process respawn is far more expensive than a GGUF mmap reload, so 900s (not 300s) matches nexus's bursty-with-gaps recall cadence. Raising the request timeout is rejected as a non-goal violation and because it would mask, not fix, cold-swap latency.

### Co-residency is enforced by an explicit `swap: false` group, not by hoping

**Decision:** Define/extend a `retrieval` group with `swap: false` containing all four embed/rerank models; leave `phi-4-mini` outside it. Confirm the existing config's group structure before editing — if uber-db's three entries currently sit in llama-swap's default (serialising) group, adding nexus's two makes recall latency a function of evicting `phi-4-mini`.

**Alternatives:** Add the two entries with no group and inherit whatever the current default is; put all five in one `swap:false` group.

**Rationale:** llama-swap serialises members of a swapping group; that is precisely the "no `nexus_recall` regression under co-resident load" success criterion turned into a config flag. Separating `phi-4-mini` means a long uber-db generation run and a nexus recall cannot evict each other — cross-group models coexist. This is the single highest-risk unknown in the migration and it is a config-read away from being resolved.

### VRAM budget is measured, with a pre-committed reduction ladder

**Decision:** Measure — do not estimate. If measured peak exceeds 85% of card capacity, reduce in this fixed order: (1) `mxbai-embed-large` context to `-c 512` (already the plan; no further room), (2) move the jina reranker to the CPU EP (frees its footprint entirely, costs latency the `ttl:0` decision then offsets), (3) reduce `phi-4-mini` GPU offload — nexus's latency-sensitive path is protected before uber-db's throughput path.

**Alternatives:** Estimating from parameter counts and quant levels; reducing offload uniformly across all five.

**Rationale:** Weight-size arithmetic (~4–5.5 GB across five small models) is the easy part; llama.cpp compute buffers and concurrent-load transients are what actually blow the budget, and they are not derivable on paper. The ordered ladder exists so the decision is already made when a number comes back red, rather than becoming a fresh debate mid-cutover.

### Cutover: baseline first, embedder second, reranker third, retirement last

**Decision:** P0 capture baseline (both models, old transports, still live) → P1 embedder migration + verify + retire Ollama path → P2 `server.py` patch + reranker migration + verify + retire daemon → P3 VRAM measurement + ADR + ops-doc cleanup.

**Alternatives:** Migrate both together in one change; reranker first.

**Rationale:** The baseline is unrecoverable once either old transport is retired, so it strictly precedes every config edit. Splitting embedder from reranker keeps a proven, precedented change (uber-db's `embeddinggemma` migration, near-identical) away from an unprecedented one (non-GGUF upstream, non-OpenAI route, cross-repo patch) — bundled, a latency or quality regression could not be attributed to one of them. The embedder also carries the silent-corruption risk and deserves an isolated verification window. Retirement of each old process trails its own verification, which is how "single end state, no dual path" is reached without a window where neither path works.

---

## Open Questions

<!-- These must be resolved before /plan runs. Planner will fail if ambiguous. -->

- **GPU model and total VRAM?** Not stated in the design and not derivable from the repo. Needed to set the 85% threshold in the reduction ladder and to size the ADR's budget table. One line: `nvidia-smi --query-gpu=name,memory.total --format=csv`.
- **May `C:\Fran\Cloned Repos\local-reranker-mcp\server.py` be modified and committed?** It is a separate, cloned repo. P2 is blocked without it — the `--port` / load-before-bind / `/health` patch is mandatory, not optional. If the repo is read-only or upstream-tracked, the fallback is vendoring a thin launcher into nexus, which changes the P2 task breakdown.
- **Does anything else on this machine depend on Ollama?** The design says Ollama "may stay installed/running for anything else that still needs it". If nothing does, P3 additionally removes the `ollama serve` step from ops docs and `ensureOllamaRunning` is deleted outright rather than merely unreferenced.
