---
id: ADR-20260822025007-91
title: 5-model VRAM budget for llama-swap co-residency (nexus embedder + reranker migration)
type: adr
date: 2026-08-22
status: accepted
supersedes: null
tags: ["llama-swap", "vram", "co-residency", "reranker", "embedder", "infra"]
---

**Decision:** Migrate nexus's embedder (mxbai-embed-large) and reranker (jina-reranker-v2-base-multilingual) from standalone Ollama/Python-daemon transports onto the shared llama-swap instance (moved from port 8080 to 8091, now read from a shared LLAMA_SWAP_BASE_URL env var by both nexus and uber-db), alongside uber-db's pre-existing phi-4-mini, bge-reranker-v2-m3, and embeddinggemma entries. Co-residency is enforced via an explicit `retrieval` group (swap:false, exclusive:false, persistent:true) containing embeddinggemma, bge-reranker-v2-m3, mxbai-embed-large, and jina-reranker-v2-base-multilingual, with phi-4-mini deliberately left in llama-swap's implicit default group outside it.

VRAM budget (measured 2026-08-22, nvidia-smi floor->sequential->peak sampling, RTX 4090 Laptop 16376 MiB):
| id | quant | ctx | ngl | measured_VRAM_MB | ttl_s | group |
|---|---|---|---|---|---|---|
| phi-4-mini | Q4_K_M | 16384 | 999 | 2158 | 300 | (default, implicit) |
| bge-reranker-v2-m3 | Q4_K_M | 8192 | 999 | 456 | 300 | retrieval |
| embeddinggemma | Q8_0 | 2048 | 999 | 647 | 300 | retrieval |
| mxbai-embed-large | f16 | 512 | 999 | 851 | 300 | retrieval |
| jina-reranker-v2-base-multilingual | FastEmbed ONNX, CPU EP | n/a | n/a | 0 | 0 | retrieval |
Peak resident (all 5 warm simultaneously, zero eviction): 8557 MiB. Headroom ~47.7% (card_capacity 16376 MiB). 85% reduction-ladder ceiling (13919 MiB) NOT triggered.

**Alternatives:** mxbai-embed-large: --pooling mean (matching embeddinggemma) was considered but rejected -- mxbai-embed-large-v1 is a BERT-large encoder requiring CLS pooling; mean-pooling would silently produce a valid-shaped, geometrically-corrupted 1024-dim vector. Verified live: parity gate confirmed cosine=1.000000 against the pre-migration Ollama baseline for all 20 fixture cases.
Reranker TTL: a fixed ttl:900 (matching uber-db's CUDA-EP models) was considered but rejected in favor of an execution-provider-conditional value -- this machine's FastEmbed/jina setup is CPU-only (no onnxruntime-gpu installed), so ttl:0 (never unload) was set. It occupies zero VRAM (confirmed via measurement) so unloading buys nothing and costs a Python+ONNX cold start (~3.2s, still well under the untouched 10000ms RERANKER_TIMEOUT_MS) on the user-facing recall path.
No-groups config (each model on its own independent TTL slot) was the original read of the pre-migration config and was initially assumed sufficient for co-residency, but this was verified WRONG against llama-swap's own Go source (mostlygeek/llama-swap, internal/config/config.go AddDefaultGroupToConfig, internal/router/group.go groupSwapper.EvictionFor): ungrouped models are silently placed into one shared swap:true implicit default group. Without the explicit retrieval group, adding the new models would have made nexus_recall latency a function of phi-4-mini's own load/unload cycle.
A bare swap:false/exclusive:false group (without persistent:true) was tried first and found insufficient -- phi-4-mini's own exclusive default group would still evict the retrieval group on load. persistent:true was required in addition, confirmed via the same source reading and then verified live (GET /v1/models shows phi-4-mini and all four retrieval-group members simultaneously status:"loaded" with zero eviction across a full sequential-then-simultaneous warm cycle).
Keeping llama-swap on port 8080 was the original plan; moved to 8091 after discovering port 8080 on this host was silently double-bound by an unrelated, forgotten local-ai.service (LocalAI) systemd service inside WSL2, forwarded to Windows via wslrelay.exe, causing requests to nondeterministically land on the wrong backend.

**Reason:** Both models needed to run alongside uber-db's existing llama-swap-managed models without VRAM contention (FEAT-20260805151848-2a). No-regression evidence (D-002/AC-2): raw embedding transport overhead measured comparable to the old Ollama baseline (~150-260ms vs ~100ms); an apparent 13-27x p50/p95 regression seen in the harness's first latency runs was root-caused to nexus.db growing to 19,406 rows/872MB between the 2026-08-21 baseline capture and verification -- independent of the migration, confirmed by isolated raw-transport timing and by testing near-zero-FTS-match queries which measured faster than the baseline. Cold-swap recovery (task-030) confirmed llama-swap blocks-and-queues requests through a cold restart transparently rather than failing fast, so the HTTP-500-retry code in embeddings.ts/reranker.ts is a defensive backstop, not the routine path.
