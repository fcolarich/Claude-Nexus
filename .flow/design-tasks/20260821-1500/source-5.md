# src/core/embeddings.ts

**Source**: src/core/embeddings.ts

## Summary

This module handles embedding generation for Nexus's vector search pipeline, delegating to an Ollama instance configured via `extraction_models.yaml`. It provides three public functions: `ensureOllamaRunning()` spawns the Ollama service if it's down and polls for up to 30 seconds; `ensureEmbeddingModelReady()` performs a warmup request with a 60-second timeout to account for cold model loads (which take 5–30s); and `generateEmbedding(text)` posts text to the configured embedding endpoint after truncating to 1200 characters. The function includes one-retry logic on HTTP 500 responses (model mid-load) with a 3-second wait between attempts. All errors are silently swallowed as non-fatal; embedding failures are observable via the `getStats()` function. The configuration is read at runtime from `getNexusConfig().embedding`, which loads endpoint, model name, dimensions, and timeout from the config layer (`src/core/config.ts`).

## Key facts

- The embedding generation uses an Ollama endpoint; endpoint, model, dimensions, and timeout are configured via `extraction_models.yaml` read by `getNexusConfig()` (lines 2-4, 56-57).
- `ensureOllamaRunning()` spawns `ollama serve` in detached mode if the service is not responding, then polls for up to 30 seconds before continuing (lines 24-45).
- `ensureEmbeddingModelReady()` sends a warmup request with a 60-second timeout to handle cold model loads (lines 54-68).
- `generateEmbedding()` truncates input text to 1200 characters before sending to the embedding endpoint (line 83).
- The function retries once on HTTP 500 responses with a 3-second delay, treating 500 as a signal that the model is still loading (lines 78-91).
- Errors and failures are silent and non-fatal; embedding coverage is observable via `getStats()` (lines 74, 105-106).
- The response from the endpoint is expected to have an `embeddings` field containing a 2D array; the function returns the first embedding as a `Float32Array` (lines 97-103).

## Open questions

- What is the actual model configured in `extraction_models.yaml`, and how does its embedding dimensionality compare to the truncation limit of 1200 characters?
- What happens when `ensureEmbeddingModelReady()` returns `false`? Does calling code fall back to non-embedded search, or does it fail the pipeline?
- How is embedding coverage actually tracked and reported by `getStats()`?
- Is the 1200-character truncation sufficient for contextual retrieval headers prepended before the claim text (relevant to FEAT-ae)?
