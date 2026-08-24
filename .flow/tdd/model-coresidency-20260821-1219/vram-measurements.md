# VRAM Budget — 5-model llama-swap pool (task-031)

Measured 2026-08-22, method per architecture.md: `nvidia-smi --query-gpu=memory.used --format=csv,noheader`
sampled with nothing warm (floor), then each model loaded sequentially via its own
route with a sample between each, then all five warm simultaneously (peak). All
five confirmed co-resident (`GET /v1/models` — every entry `status.value: "loaded"`)
at the peak sample, no eviction across the whole sequence — direct proof the
`retrieval` group (`swap:false, exclusive:false, persistent:true`) and `phi-4-mini`'s
separate implicit default group coexist as designed (D-010).

Card: NVIDIA GeForce RTX 4090 Laptop GPU, capacity 16376 MiB (gating-environment.md).
85% reduction-ladder trigger ceiling: 13,919 MiB (D-011).

## Floor (nothing warm)

4445 MiB — other GPU consumers already resident on this machine (desktop compositor,
browser, etc.), unrelated to llama-swap.

## Per-model measured footprint (sequential load order)

| id | quant | ctx | ngl | measured_VRAM_MB (delta) | ttl_s | group |
|---|---|---|---|---|---|---|
| phi-4-mini | Q4_K_M | 16384 | 999 | 2158 | 300 | (default, implicit) |
| bge-reranker-v2-m3 | Q4_K_M | 8192 | 999 | 456 | 300 | retrieval |
| embeddinggemma | Q8_0 | 2048 | 999 | 647 | 300 | retrieval |
| mxbai-embed-large | f16 | 512 | 999 | 851 | 300 | retrieval |
| jina-reranker-v2-base-multilingual | (FastEmbed ONNX, CPU EP) | n/a | n/a | 0 | 0 | retrieval |

jina's 0 MB delta confirms gating-environment.md's Q2 finding (CPU-only execution
provider on this machine, no CUDA) — it occupies zero VRAM regardless of residency,
which is also why D-009's `ttl: 0` (never unload) costs nothing to leave resident.

## Peak (all five warm simultaneously)

**8557 MiB** resident, all five `status.value: "loaded"`.

- card_capacity_MB: 16376
- peak_resident_MB: 8557
- headroom_pct: (16376 − 8557) / 16376 ≈ **47.7% free**
- 85% ladder-trigger ceiling: 13,919 MiB — peak is **well under**, by 5362 MiB

## Reduction ladder (task-032)

Not triggered. Peak (8557 MiB) is 61.9% of ladder-trigger ceiling (13,919 MiB) and
52.2% of total card capacity (16376 MiB) — no reduction applied.
