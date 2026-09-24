---
id: ADR-20260924203653-63
title: Rerank with uber-db's shared bge-reranker-v2-m3 instead of the jina Python server
type: adr
date: 2026-09-24
status: accepted
supersedes: null
tags: ["reranker", "bge", "jina", "llama-swap", "recall", "latency"]
---

**Decision:** claude-nexus reranks prompt-driven recall with bge-reranker-v2-m3 served by llama.cpp (--reranking) through the single llama-swap instance on 127.0.0.1:8091 (/upstream/bge-reranker-v2-m3/rerank), the same resident (ttl 0) instance uber-db uses. llama.cpp returns raw logits in {results:[{index, relevance_score}]}, so src/core/reranker.ts applies a sigmoid (bge's documented normalization) and filters by reranker.threshold (0.2) client-side, keeping the threshold on the 0-1 scale jina returned. RERANK_INPUT_CAP in src/core/recall.ts rises from 3 to 10. The jina-reranker-v2-base-multilingual entry (python local-reranker-mcp server.py --http) is removed from llama-swap's config, and the unused reranker.script_path config key is dropped.

**Alternatives:** Keep jina for nexus and bge for uber-db: two rerankers resident, and jina runs on CPU (FastEmbed ONNX). Move uber-db to jina: measured 12-16x slower on the same 30 code chunks (n=30 14.2 s vs ~0.87 s; n=1 337 ms vs 29 ms). Keep jina's server-side threshold semantics by leaving raw bge logits and re-tuning the threshold on the logit scale: rejected because a 0-1 score keeps the existing 0.2 convention and the confidence-style reading of scores.

**Reason:** Measured 2026-09-24 (uber-db NOTE-20260924143939-9d): jina's cost is why RERANK_INPUT_CAP was 3 (~72 ms for 3 memories against a 100 ms envelope). On bge, real nexus memory bodies (~500 chars) rerank at ~23 ms for 3, ~67 ms for 5 and ~82 ms median for 10 (tails ~275 ms) with the GPU busy with uber-db's prefix backfill, so the recall hook can rerank the head of the fused pool rather than only the top 3. One GPU reranker shared by both projects removes a second resident model and a Python process from llama-swap. A live check scored the relevant memory 0.996 while unrelated ones fell below the 0.2 floor.
