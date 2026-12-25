/**
 * Embedding generation for vector search.
 * Endpoint, model, dimensions and timeout come from extraction_models.yaml
 * via getNexusConfig() — see src/core/config.ts.
 *
 * Provider is llama-swap (D-001). Ollama is retired. Response shape is OpenAI:
 *   { object: 'list', data: [{ embedding: number[] }] }
 */

import { getNexusConfig } from './config.js';
import { ensureLlamaSwapReady } from './llama-swap.js';

// Gated against mxbai-embed-large's real context window (bert.context_length = 512
// tokens, verified 2026-08-21 via `ollama show mxbai-embed-large`) — see
// .flow/tdd/retrieval-recall-indexing-20260821-1419/embed-context-window-check.md.
// Shared by document embedding and query embedding (recallByQuery, hybridSearch,
// hybridSearchMemories, embedUnindexed, prompt-runner).
// 1402, not 1400: buildEmbedInput's (src/core/memories.ts) worst case is
// HEADER_MAX_CHARS(200) + "\n\n"(2) + BODY_MAX_CHARS(1200) = 1402 chars. A cap
// of 1400 would silently clip the last 2 chars of the body whenever both
// budgets are maxed, breaking the requirement that body content stay
// bit-identical to the pre-header baseline (needed to attribute a Recall@K
// delta to the header alone). 1402 chars is still well inside the 512-token
// window with margin.
export const EMBED_INPUT_MAX_CHARS = 1402;

/** Start of a failed response's body on one line, for the log. */
export async function errorBody(response: Response): Promise<string> {
	try {
		return (await response.text()).replace(/\s+/g, ' ').trim().slice(0, 200) || '(empty body)';
	} catch {
		return '(unreadable body)';
	}
}

/**
 * One embedding call to confirm the model is loaded and responsive.
 * Passed as the warmup callback to ensureLlamaSwapReady.
 */
async function warmupEmbed(): Promise<boolean> {
	const cfg = getNexusConfig().embedding;
	try {
		const response = await fetch(cfg.endpoint, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ model: cfg.model, input: 'warmup' }),
			signal: AbortSignal.timeout(60_000), // wait up to 60s for cold load
		});
		return response.ok;
	} catch {
		return false;
	}
}

/**
 * Ensure the embedding model is loaded before a bulk pass.
 * Delegates to ensureLlamaSwapReady — two-tier check: proxy liveness then
 * model warmth. Returns true if ready, false if unavailable.
 */
export async function ensureEmbeddingModelReady(): Promise<boolean> {
	const cfg = getNexusConfig().embedding;
	return ensureLlamaSwapReady(cfg.model, warmupEmbed);
}

/**
 * Generate an embedding for the given text.
 * On HTTP 500 (mid-run cold-swap): waits 3s, forces a fresh readiness check,
 * then retries once. Returns null on any persistent error — non-fatal.
 * Embedding coverage is surfaced by getStats() so the silent path is observable.
 */
export async function generateEmbedding(text: string): Promise<Float32Array | null> {
	const cfg = getNexusConfig().embedding;
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			const response = await fetch(cfg.endpoint, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ model: cfg.model, input: text.slice(0, EMBED_INPUT_MAX_CHARS) }),
				signal: AbortSignal.timeout(cfg.timeout_ms),
			});

			if (!response.ok) {
				if (response.status === 500 && attempt === 0) {
					// Mid-run cold-swap recovery — wait for model reload, then retry once.
					// force:true bypasses the memo so the new readiness state is picked up.
					await new Promise(r => setTimeout(r, 3000));
					await ensureLlamaSwapReady(cfg.model, warmupEmbed, { force: true });
					continue;
				}
				console.warn(`[embeddings] ${cfg.provider} returned HTTP ${response.status} for ${text.length} chars: ${await errorBody(response)}`);
				return null;
			}

			const data = (await response.json()) as { object: string; data: { embedding: number[] }[] };
			if (!Array.isArray(data.data) || data.data.length === 0 || data.data[0].embedding.length === 0) {
				console.warn('[embeddings] embedding endpoint returned empty result');
				return null;
			}

			return new Float32Array(data.data[0].embedding);
		} catch {
			// Silently swallow — the embedding model may simply not be running
			return null;
		}
	}
	return null;
}

/**
 * Embed a search query: configured embedding.query_prefix + text. The cap applies to the
 * combined string; the query is trimmed, never the prefix.
 */
export async function generateQueryEmbedding(text: string): Promise<Float32Array | null> {
	const prefix = getNexusConfig().embedding.query_prefix ?? '';
	return generateEmbedding(prefix + text.slice(0, Math.max(0, EMBED_INPUT_MAX_CHARS - prefix.length)));
}
