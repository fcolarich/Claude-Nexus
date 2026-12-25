/**
 * Cross-encoder reranking client for llama-swap / bge-reranker-v2-m3 (llama.cpp --reranking).
 * Endpoint, threshold and timeout come from extraction_models.yaml via getNexusConfig().
 *
 * Provider is llama-swap (D-001, D-008). The bespoke reranker-daemon spawn helper is
 * deleted; readiness is delegated to ensureLlamaSwapReady (D-008).
 * Same model instance uber-db reranks with — one resident reranker on the GPU instead
 * of a second CPU-bound Python server (jina measured 12-16x slower on 2026-09-24).
 * Response shape: {results: [{index, relevance_score}]}, scores are raw logits.
 */

import { getNexusConfig } from './config.js';
import { errorBody } from './embeddings.js';
import { ensureLlamaSwapReady } from './llama-swap.js';

export interface RerankResult {
	index: number;
	score: number;
}

// bge-reranker's documented normalization; keeps `threshold` on the same 0-1
// scale the jina server used to return.
const sigmoid = (x: number): number => 1 / (1 + Math.exp(-x));

/**
 * One rerank call to confirm the model is loaded and responsive.
 * Passed as the warmup callback to ensureLlamaSwapReady.
 */
async function warmupRerank(): Promise<boolean> {
	const cfg = getNexusConfig().reranker;
	try {
		const response = await fetch(cfg.endpoint, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ query: 'warmup', documents: ['warmup'] }),
			signal: AbortSignal.timeout(60_000), // wait up to 60s for cold load
		});
		return response.ok;
	} catch {
		return false;
	}
}

/**
 * Rerank `documents` by relevance to `query` via the local cross-encoder.
 * Returns results sorted by score descending, filtered to >= threshold, or
 * null on any error (disabled, daemon down, timeout, bad response) — non-fatal,
 * same contract as generateEmbedding(). Callers must fall back to their existing
 * ranking when this returns null.
 */
export async function rerank(
	query: string,
	documents: string[],
	threshold?: number
): Promise<RerankResult[] | null> {
	const cfg = getNexusConfig().reranker;
	if (!cfg.enabled || documents.length === 0) return null;

	const ready = await ensureLlamaSwapReady(cfg.model, warmupRerank);
	if (!ready) return null;

	try {
		const response = await fetch(cfg.endpoint, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ query, documents }),
			signal: AbortSignal.timeout(cfg.timeout_ms),
		});

		if (!response.ok) {
			console.warn(`[reranker] endpoint returned HTTP ${response.status}: ${await errorBody(response)}`);
			return null;
		}

		const data = (await response.json()) as { results?: { index: number; relevance_score: number }[] };
		if (!Array.isArray(data?.results)) return null;

		const floor = threshold ?? cfg.threshold;
		return data.results
			.filter(r => Number.isInteger(r.index) && r.index >= 0 && r.index < documents.length && typeof r.relevance_score === 'number')
			.map(r => ({ index: r.index, score: cfg.score === 'probability' ? r.relevance_score : sigmoid(r.relevance_score) }))
			.filter(r => r.score >= floor)
			.sort((a, b) => b.score - a.score);
	} catch {
		// Silently swallow — llama-swap may simply not be running
		return null;
	}
}
