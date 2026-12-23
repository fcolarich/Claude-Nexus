/**
 * Cross-session search over rolling session digests (capture/digest.ts).
 * Relevance first: RRF over FTS and vector rank, then a mild recency boost so a
 * later session wins a near-tie without burying the session that decided it.
 */

import type Database from 'better-sqlite3';
import { generateEmbedding } from './embeddings.js';
import { normalize } from './memories.js';
import { rrfFuse } from './rrf.js';
import { sanitizeFts5Query } from './search.js';

const POOL = 50;
const RECENCY_WEIGHT = 0.2;
const RECENCY_HALF_DAYS = 60;
// KNN always returns neighbours. Labelled eval (scripts/digest-floor-eval.mjs, 2026-12-23): 1-2% of pairs under
// 0.70 are relevant, none under 0.55. 0.60 keeps 92% of the relevant ones (0.55: 94%, 0.65: 84%) and returns
// a third less for off-topic queries than 0.55.
const VEC_MIN_COSINE = 0.6;

export interface SessionDigestHit {
	session_id: string;
	project: string;
	last_active: string | null;
	digest: string;
	jsonl_path: string;
	score: number;
}

interface Row { rowid: number; session_id: string; project: string; last_active: string | null; digest_at: string | null; digest: string; jsonl_path: string }

export async function searchSessionDigests(
	db: Database.Database,
	query: string,
	opts: { project?: string; limit?: number; embed?: (text: string) => Promise<Float32Array | null>; now?: number; minCosine?: number } = {},
): Promise<SessionDigestHit[]> {
	const q = query.trim();
	if (!q) return [];
	const limit = opts.limit ?? 10;
	const embed = opts.embed ?? generateEmbedding;
	const projectFilter = opts.project ? `AND s.project = @project` : '';

	let ftsIds: number[] = [];
	try {
		ftsIds = (db.prepare(`
			SELECT s.rowid AS rowid FROM session_digest_fts f
			JOIN sessions s ON s.session_id = f.session_id
			WHERE session_digest_fts MATCH @q ${projectFilter}
			ORDER BY f.rank LIMIT ${POOL}
		`).all({ q: sanitizeFts5Query(q), project: opts.project }) as { rowid: number }[]).map(r => r.rowid);
	} catch { /* malformed FTS query — vector lane may still answer */ }

	let vecIds: number[] = [];
	const vec = await embed(q).catch(() => null);
	if (vec) {
		try {
			// KNN over the whole table, then filter: a project-scoped KNN is not supported by vec0.
			const knn = db.prepare(`
				SELECT rowid, distance FROM session_digest_vec WHERE embedding MATCH json(?) ORDER BY distance LIMIT ${POOL * 4}
			`).all(JSON.stringify(Array.from(normalize(vec)))) as { rowid: number; distance: number }[];
			// Unit vectors: L2 distance d maps to cosine 1 - d²/2.
			const ids = knn.filter(r => 1 - (r.distance * r.distance) / 2 >= (opts.minCosine ?? VEC_MIN_COSINE)).map(r => r.rowid);
			if (ids.length && opts.project) {
				const keep = new Set((db.prepare(
					`SELECT rowid FROM sessions WHERE project = ? AND rowid IN (${ids.join(',')})`
				).all(opts.project) as { rowid: number }[]).map(r => r.rowid));
				vecIds = ids.filter(id => keep.has(id));
			} else {
				vecIds = ids;
			}
			vecIds = vecIds.slice(0, POOL);
		} catch { /* vec0 unavailable — FTS only */ }
	}

	const fused = rrfFuse([ftsIds, vecIds].filter(l => l.length > 0));
	if (fused.length === 0) return [];

	const rows = new Map((db.prepare(`
		SELECT rowid, session_id, project, last_active, digest_at, digest, jsonl_path FROM sessions
		WHERE rowid IN (${fused.map(f => f.id).join(',')}) AND digest IS NOT NULL
	`).all() as Row[]).map(r => [r.rowid, r]));

	const now = opts.now ?? Date.now();
	const hits: SessionDigestHit[] = [];
	for (const { id, score } of fused) {
		const r = rows.get(id);
		if (!r) continue;
		const when = Date.parse(r.last_active ?? (r.digest_at ? r.digest_at.replace(' ', 'T') + 'Z' : ''));
		const ageDays = Number.isFinite(when) ? Math.max(0, (now - when) / 86_400_000) : Infinity;
		const boost = 1 + RECENCY_WEIGHT * Math.exp(-ageDays / RECENCY_HALF_DAYS);
		hits.push({ session_id: r.session_id, project: r.project, last_active: r.last_active, digest: r.digest, jsonl_path: r.jsonl_path, score: score * boost });
	}
	return hits.sort((a, b) => b.score - a.score).slice(0, limit);
}

export function formatSessionDigestHits(query: string, hits: SessionDigestHit[]): string {
	if (hits.length === 0) return `No session digests match "${query}".`;
	const lines = hits.map(h => {
		const date = h.last_active ? h.last_active.slice(0, 10) : 'unknown date';
		return `- **${date}** ${h.project} — session_id: ${h.session_id}\n  ${h.digest}\n  transcript_path: ${h.jsonl_path}`;
	});
	return `# Sessions matching "${query}" (${hits.length})\n\nDrill into one with nexus_search_session(session_id, query).\n\n${lines.join('\n')}`;
}
