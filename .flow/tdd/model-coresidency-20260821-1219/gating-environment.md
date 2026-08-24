# Gating Environment Findings — task-001

Date: 2026-08-21

---

## Q1: GPU model + total VRAM

**Answer:** NVIDIA GeForce RTX 4090 Laptop GPU — **16376 MiB** total VRAM.

**85% threshold (D-011 reduction ladder trigger):** 0.85 × 16376 = **13,919 MiB**

**Command and evidence:**

```text
$ nvidia-smi --query-gpu=name,memory.total --format=csv
name, memory.total [MiB]
NVIDIA GeForce RTX 4090 Laptop GPU, 16376 MiB
```

**Implication for task-032/task-033:** The ADR budget table should state 16376 MiB total capacity and 13,919 MiB as the ladder-trigger ceiling. The reduction ladder activates only if peak VRAM across all four retrieval models exceeds that ceiling.

---

## Q2: FastEmbed execution provider (jina ONNX session)

**Answer:** **CPU EP only.** CUDA EP is not available.

**Evidence:**

```text
$ pip show onnxruntime onnxruntime-gpu
Name: onnxruntime
Version: 1.27.0
Required-by: chromadb, fastembed, faster-whisper, pymupdf-layout, rapidocr-onnxruntime
WARNING: Package(s) not found: onnxruntime-gpu

$ python -c "import onnxruntime; print('Available providers:', onnxruntime.get_available_providers())"
Available providers: ['AzureExecutionProvider', 'CPUExecutionProvider']
```

`onnxruntime-gpu` is not installed; `CUDAExecutionProvider` does not appear in the provider list. FastEmbed's jina ONNX session runs on CPUExecutionProvider.

**Implication for task-021 (D-009):** Reranker TTL must be set to **`ttl: 0`** (CPU EP → never unload). `ttl: 900` would be wrong here — it would cause llama-swap to evict a Python/ONNX process that takes several seconds to respawn, putting that cold-start latency on the user-facing recall path.

---

## Q3: Other Ollama dependents on this machine

**Answer:** **Yes — uber-db depends on Ollama.** `ensureOllamaRunning` must be merely unreferenced in nexus, not deleted outright.

**Evidence:**

uber-db production main branch (`C:/Fran/uber-db/src/`) actively imports and uses Ollama as its default embedding provider:

- `src/config.ts` lines 17, 24, 194, 198: default `provider: 'ollama'`, default endpoint `http://localhost:11434/api/embed`
- `src/embeddings.ts`: re-exports from `ollama-client.ts`
- `src/ollama-client.ts` line 473: spawns `ollama serve` when the daemon is not running
- `src/ollama-client.ts` line 101: hardcoded fallback `http://127.0.0.1:11434`

Ollama is also registered as a Windows startup item:

```text
$ reg query "HKCU\Software\Microsoft\Windows\CurrentVersion\Run"
Ollama    REG_SZ    "C:\Users\Fran\AppData\Local\Programs\Ollama\ollama app.exe"
```

No Ollama Windows service (sc query ollama → service does not exist). It auto-starts via the user startup registry key.

**Implication for task-016:** Do NOT delete `ensureOllamaRunning` outright. uber-db still requires Ollama to be running for its default embedding path. If nexus stops starting Ollama and uber-db also fails to start it for any reason, uber-db embedding breaks. The safe disposition for nexus is to leave `ensureOllamaRunning` defined but call it nowhere — the function becomes dead code that can be garbage-collected in a future pass once uber-db has completed its own llama-swap migration.

**Implication for task-034 (ops docs):** The `ollama serve` step must remain in the ops docs. uber-db needs Ollama running; it is not nexus's sole consumer.
