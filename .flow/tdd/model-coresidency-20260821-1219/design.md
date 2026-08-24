# Design: Local model co-residency for nexus's reranker + embedder

FEAT-20260805151848-2a

## Problem

nexus currently runs two independent, uncoordinated local-inference processes on
the same GPU, alongside a third (llama-swap) already used by uber-db:

1. **Embedder** — `mxbai-embed-large`, served by a standalone Ollama instance
   (`http://127.0.0.1:11434/api/embed`), resident via Ollama's own `keep_alive`
   idle-unload policy. [`src/core/config.ts:76-82`]
2. **Reranker** — `jina-reranker-v2-base-multilingual`, served by a standalone
   Python/FastEmbed HTTP daemon (`local-reranker-mcp/server.py --http`,
   hardcoded port 8931), with no idle-unload at all — it stays resident until
   the process is killed. [`src/core/config.ts:114-120`,
   `C:\Fran\Cloned Repos\local-reranker-mcp\server.py`]
3. **llama-swap** — already live at `C:\Fran\tools\llama-swap\config.yaml`,
   currently hosting `phi-4-mini`, `bge-reranker-v2-m3`, and `embeddinggemma`
   (uber-db's embedder, migrated 2026-07-28) under one TTL-arbitrated pool
   (`ttl: 300` per model).

These three processes have zero mutual visibility into each other's VRAM
budget. This is the same class of incident already documented for uber-db
(`_documents/design/embedding-transport-llama-swap.md` in the `uber-db` repo):
up to 7 concurrent `llama-server.exe`-class processes, 100% GPU util,
~2.27 tok/s, timeouts past 120s. uber-db's fix — migrating its embedding
transport onto llama-swap — is proven and live; its design doc explicitly
recommends claude-nexus do the same for `mxbai-embed-large`, and flags the
reranker as a second, still-uncoordinated process.

## Goals

- Both nexus's embedder (`mxbai-embed-large`) and reranker
  (`jina-reranker-v2-base-multilingual`) run as llama-swap-managed model
  entries in `C:\Fran\tools\llama-swap\config.yaml`, sharing the same
  TTL-arbitrated pool as uber-db's `phi-4-mini` / `bge-reranker-v2-m3` /
  `embeddinggemma`.
- The standalone Ollama-hosted `mxbai-embed-large` and the standalone
  `local-reranker-mcp/server.py --http` daemon are retired — not kept as a
  fallback path. One VRAM manager (llama-swap) for all locally-served models
  nexus and uber-db use.
- Document the resulting VRAM budget: what's resident simultaneously, worst
  case, at the configured TTLs.
- No regression in `nexus_recall` latency or reranker/embedding output
  quality vs. the current Ollama/standalone baseline.

## Non-goals

- Changing the embedding model (`mxbai-embed-large`) or reranker model
  (`jina-reranker-v2-base-multilingual`) themselves — this is a transport
  migration, not a model swap.
- Changing uber-db's own config or its existing `embeddinggemma` /
  `phi-4-mini` / `bge-reranker-v2-m3` entries, beyond adding nexus's two
  entries alongside them.
- Retuning `RERANKER_THRESHOLD` / cosine-floor / recall-budget values —
  those stay as currently configured unless the migration itself changes
  score semantics (see Key Questions).
- A generic multi-provider abstraction, hot-reload, or automatic
  provider-level failover. One config, one path, matching the "keep only one"
  constraint.
- Building new tests for the config/glue code — per user instruction, add
  tests only where genuinely useful (e.g. if a parsing/branching bug class is
  easy to hit silently).

## Constraints

- **Single end state, no dual path.** Unlike uber-db's own migration (which
  kept `'ollama'` as a selectable fallback provider), this migration removes
  the Ollama-hosted `mxbai-embed-large` and the standalone reranker daemon
  once the llama-swap path is verified. No permanent dual-provider config.
- **No regression** on `nexus_recall` latency or on embedding/rerank output
  (scores, ranking) vs. today's baseline.
- **No tests unless genuinely useful** — this is glue/config work, not new
  business logic; default to no new test files.
- Must not require changing the embedding or reranking *models* — same
  weights, same output contract.
- Existing `RERANKER_ENABLED` / `RERANKER_ENDPOINT` / `RERANKER_THRESHOLD` /
  `RERANKER_TIMEOUT_MS` env-var surface and `extraction_models.yaml` structure
  stay recognizable — this is a transport change under the same config
  keys, not a new config schema.

## Proposed Approach: Full consolidation onto llama-swap

Two migrations, both landing in the same shared `config.yaml` pool:

### 1. Embedder: `mxbai-embed-large` → llama-swap

Mirrors uber-db's proven `embeddinggemma` migration
(`_documents/design/embedding-transport-llama-swap.md` in `uber-db`) almost
exactly:

- Add a `mxbai-embed-large` entry to `C:\Fran\tools\llama-swap\config.yaml`:
  `--embedding`, `--pooling mean` (or whichever pooling `mxbai-embed-large`'s
  architecture requires — confirm, don't assume it matches embeddinggemma),
  context window matching nexus's current usage, `ttl: 300` (consistent with
  existing entries), full GPU offload (`-ngl 999`).
- Point `src/core/config.ts`'s `embedding.endpoint` default at llama-swap's
  `/v1/embeddings` (`http://localhost:8091/v1/embeddings`) instead of
  Ollama's `/api/embed`.
- `src/core/embeddings.ts` (nexus's equivalent of uber-db's
  `generateEmbedding`) needs a response-shape change: llama-swap/llama-server
  returns the OpenAI-compatible `{object:'list', data:[{embedding:[...]}]}`
  envelope, not Ollama's `{embeddings:[[...]]}`. Since this migration retires
  Ollama entirely (per constraints), this can be a straight swap of the
  parsing branch rather than a provider-keyed branch — no need to keep both
  shapes alive.
- Retire the Ollama-hosted `mxbai-embed-large` residency once verified
  (stop relying on Ollama's `keep_alive` for this model; Ollama itself may
  stay installed/running for anything else that still needs it, but this
  model's serving path moves entirely).

### 2. Reranker: standalone Python daemon → llama-swap

Novel relative to uber-db's precedent — `jina-reranker-v2-base-multilingual`
via FastEmbed is not a GGUF/`llama-server` model, so it can't reuse the
`llama-server.exe --embedding` pattern. llama-swap's `cmd:` field is a
generic process launcher (exec a command, wait for `${PORT}` to come up,
reverse-proxy, kill on TTL idle) — it does not require the wrapped process
to be `llama-server` specifically, only that it speaks HTTP on the assigned
port.

- Patch `local-reranker-mcp/server.py`'s `_run_http()` to read the port from
  a CLI arg (`--port ${PORT}`) instead of the hardcoded `8931` default, so
  llama-swap can assign it dynamically.
- Add a `jina-reranker-v2-base-multilingual` entry to `config.yaml` with
  `cmd: python server.py --http --port ${PORT}`, `ttl: 300` (or a value
  chosen to match the existing `RERANKER_TIMEOUT_MS` / usage cadence — see
  Key Questions).
- Since the reranker's request/response endpoint (`/rerank`, custom
  sigmoid-normalized score contract) is nexus/uber-db-specific, not an
  OpenAI-compatible route, confirm llama-swap's reverse proxy passes
  arbitrary paths through unmodified (expected, since it's a transparent
  proxy per the uber-db design doc, but not yet confirmed for a non-standard
  route + non-`llama-server` upstream).
- Update `src/core/config.ts`'s `reranker.endpoint` /
  `RERANKER_ENDPOINT` default to the llama-swap-proxied port instead of the
  daemon's own hardcoded 8931 — llama-swap assigns the upstream port
  dynamically, so the reranker's public URL becomes llama-swap's own port
  (`8091`) with the model name in the path, same as the embedder change.
- Retire the standalone `python server.py --http` daemon (both its manual
  start and its unmanaged, TTL-less residency) once verified.

### Resulting pool

`C:\Fran\tools\llama-swap\config.yaml` ends with five entries sharing one
TTL-arbitrated budget: `phi-4-mini`, `bge-reranker-v2-m3`, `embeddinggemma`
(uber-db's), `mxbai-embed-large`, `jina-reranker-v2-base-multilingual`
(nexus's). VRAM budget documentation (goal #3) covers worst-case concurrent
residency across all five.

## Key Questions (for /architect)

1. What pooling strategy does `mxbai-embed-large`'s architecture require —
   confirm it's `mean` (matching embeddinggemma) before assuming, since a
   wrong `--pooling` value silently produces degraded/wrong-shaped
   embeddings (uber-db's design doc calls this out explicitly for their own
   migration).
2. Does llama-swap's health/readiness probe (used by
   `ensureLlamaSwapReady`-equivalent logic) require an OpenAI-compatible
   route, or is a bare TCP/HTTP-up check sufficient for a model whose actual
   endpoint is a non-standard path like `/rerank`? This determines whether
   nexus needs its own readiness wrapper vs. can reuse llama-swap's generic
   one.
3. Should nexus write its own `ensureLlamaSwapReady`-equivalent (ping → spawn
   → poll → warmup) from scratch, or is there a shared/extractable
   implementation worth pulling from uber-db's `src/llama-swap-client.ts`
   (even read-only reference, given it's a separate repo)?
4. What TTL should the reranker entry use? uber-db's models default to 300s;
   nexus's reranker currently has no idle-unload at all (stays resident
   indefinitely) and a `RERANKER_TIMEOUT_MS` of 10000 — need to confirm 300s
   doesn't cause cold-swap latency to blow past nexus's existing call
   timeout, especially since recall is on a user-facing latency-sensitive
   path (goal: no `nexus_recall` regression).
5. Concurrent GPU residency: with 5 models now sharing one llama-swap pool
   (up from 3), does the worst-case simultaneous-load scenario (e.g. an
   uber-db index run + a nexus recall/capture cycle overlapping) fit in
   available VRAM at `-ngl 999` for all five, or does one entry need reduced
   GPU offload / a smaller context window? This is the actual VRAM-budget
   deliverable from goal #3 and needs real measurement, not an estimate.
6. Cutover sequencing: migrate embedder and reranker together, or embedder
   first (lower-risk, proven pattern) with the reranker as a fast-follow once
   the `--port` patch and generic-cmd wrapping are validated? Affects task
   breakdown in /plan.

## Success Criteria

- `mxbai-embed-large` and `jina-reranker-v2-base-multilingual` both resolve
  through `C:\Fran\tools\llama-swap\config.yaml` entries; the standalone
  Ollama-hosted embedder and the standalone `local-reranker-mcp/server.py
  --http` daemon are no longer started/relied upon.
- `nexus_recall` end-to-end latency (embed query → rerank candidates →
  return) measured under co-resident load (llama-swap serving all 5 models,
  at least one non-nexus model recently active) shows no regression vs. the
  pre-migration baseline.
- Embedding output (vector values) and reranker output (scores, ranking
  order) for a fixed set of test inputs match the pre-migration baseline
  within floating-point tolerance — confirms the transport change didn't
  silently alter pooling/normalization semantics.
- VRAM budget for the full 5-model pool is documented (peak resident set,
  per-model footprint, TTL values) in an ADR or note per the project's
  doc-maintenance protocol.
- No manual `ollama serve` or `python server.py --http` step remains in
  nexus's startup/operational docs for these two models.
