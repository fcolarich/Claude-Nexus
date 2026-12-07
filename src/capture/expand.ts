/**
 * Capture-time expansion. A near-duplicate candidate used to be dropped (touch-only),
 * losing whatever new facts it carried until a distill sweep happened to re-cluster
 * the topic. When the candidate brings identifiers the match lacks, merge the two now
 * with distill's prompt and supersede the match. Every failure path returns null and
 * the caller falls back to touch-only, so the match is never lost.
 */
import Database from 'better-sqlite3';
import { getNexusConfig } from '../core/config.js';
import { decayFor } from '../core/decay.js';
import { insertMemory, embedMemory, mergeVerbatims, earliestStale, clampGlobalScope } from '../core/memories.js';
import { recordSupersedeVersion } from '../core/memory-versions.js';
import { extractIdentifiers, unionIdentifiers } from '../core/identifiers.js';
import { mergePrompt, firstJsonObject, hasEscapeDamage, loadStoredVector, isIncoherent, MERGE_COVERAGE_FLOOR } from '../core/distill.js';
import type { Memory, MemoryType, AtomScope, DecayClass } from '../core/types.js';

const MEMORY_TYPES = new Set(['preference', 'convention', 'failure', 'correction', 'decision', 'insight', 'tool_quirk', 'reference', 'handoff']);
const DECAY_CLASSES = new Set(['stable', 'architecture', 'api_contract', 'implementation']);
const SCOPES = new Set(['global', 'shared', 'project']);

/**
 * Identifiers distinctive enough to signal a genuinely new fact. CamelCase words and
 * bare numbers match almost every paraphrase, which would turn every dedup hit into
 * a model call.
 */
export function strictIdentifiers(text: string): string[] {
	return extractIdentifiers(text).filter(t =>
		(/[A-Za-z]/.test(t) && /[._\/\\]/.test(t)) || /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(t));
}

export interface ExpandCandidate {
	title: string;
	body: string;
	confidence: number;
	tags: string[];
	stale_after?: string | null;
	verbatim?: string | null;
}

export async function expandMemory(
	db: Database.Database,
	match: Memory,
	cand: ExpandCandidate,
	candVec: Float32Array, // normalized
	embedFn: (text: string) => Promise<Float32Array | null>,
	callFn: (system: string, user: string) => Promise<string>,
	sessionId: string | null
): Promise<string | null> {
	// A pending-grade candidate must not ride into an approved row, and a retired match
	// must not be reborn at full confidence with a clean ledger.
	if (cand.confidence < getNexusConfig().capture.auto_approve_confidence) return null;
	const retired = db.prepare(`
		SELECT 1 FROM diagnostics WHERE type = 'stale' AND json_valid(details)
			AND json_extract(details, '$.reason') IN ('never_helped', 'dead_refs') AND json_extract(details, '$.memory_id') = ?
	`).get(match.id);
	if (retired) return null;

	const known = new Set([...match.identifiers, ...strictIdentifiers(`${match.title}\n${match.body}`)]);
	const fresh = strictIdentifiers(`${cand.title}\n${cand.body}`).filter(t => !known.has(t));
	if (fresh.length === 0) return null;

	// Coherence veto: refuse to fold a candidate into a match it is not about, before
	// paying for a model call. No stored match vector -> fails open.
	const minCoherence = getNexusConfig().distill.min_coherence;
	if (minCoherence > 0) {
		const mr = db.prepare(`SELECT rowid FROM memories WHERE id = ?`).get(match.id) as { rowid: number } | undefined;
		const mv = mr ? loadStoredVector(db, mr.rowid) : null;
		if (mv && isIncoherent([mv, candVec], minCoherence)) return null;
	}

	// Size veto (chain-compounding guard): never grow an already-large memory.
	const maxBodyChars = getNexusConfig().distill.max_body_chars;
	if (maxBodyChars > 0 && match.body.length > maxBodyChars) return null;

	const listing = [match, cand].map((c, i) => `[${i + 1}] ${c.title}\n${c.body}`).join('\n\n');
	let obj: Record<string, unknown> | null;
	try {
		obj = firstJsonObject(await callFn(mergePrompt(2), listing));
	} catch {
		return null;
	}
	if (!obj || typeof obj.title !== 'string' || typeof obj.body !== 'string'
		|| hasEscapeDamage(`${obj.title}\n${obj.body}`)) return null;
	if (maxBodyChars > 0 && obj.body.length > maxBodyChars) return null;

	const memory_type = MEMORY_TYPES.has(obj.memory_type as string) ? obj.memory_type as MemoryType : match.memory_type;
	const modelScope = SCOPES.has(obj.scope as string) ? obj.scope as AtomScope : match.scope;
	const ins = insertMemory(db, {
		title: (obj.title as string).slice(0, 120),
		body: obj.body as string,
		memory_type,
		scope: clampGlobalScope(modelScope === 'project' && !match.project ? match.scope : modelScope, memory_type, match.scope),
		project: match.project,
		// The candidate's model score is not evidence; keep what the match earned.
		confidence: match.confidence,
		decay_class: decayFor(memory_type, DECAY_CLASSES.has(obj.decay_class as string) ? obj.decay_class as DecayClass : match.decay_class),
		review_status: match.review_status,
		source_session_id: sessionId,
		discovered_from: null,
		tags: Array.isArray(obj.tags)
			? (obj.tags as unknown[]).filter(t => typeof t === 'string').map(t => (t as string).toLowerCase()).slice(0, 5)
			: match.tags,
		load_at_init: match.load_at_init === 1,
		promotion_target: match.promotion_target,
		identifiers: unionIdentifiers(match.identifiers, extractIdentifiers(`${cand.title}\n${cand.body}`)),
		stale_after: earliestStale(match.stale_after, cand.stale_after),
		verbatim: mergeVerbatims(match.verbatim, cand.verbatim),
		from_correction: match.from_correction === 1 || !!cand.verbatim,
	});
	if (!ins.inserted) return null;

	const discard = () => { db.prepare(`DELETE FROM memories WHERE id = ?`).run(ins.id); return null; };
	if (!(await embedMemory(db, ins.id, embedFn))) return discard();

	// Coverage gate against both sources. The candidate has no stored vector, so its
	// in-memory one is used; a merge that drifted from either would lose its facts.
	const rowid = (id: string) => (db.prepare(`SELECT rowid FROM memories WHERE id = ?`).get(id) as { rowid: number }).rowid;
	const mergedVec = loadStoredVector(db, rowid(ins.id));
	const matchVec = loadStoredVector(db, rowid(match.id));
	if (!mergedVec) return discard();
	const dot = (a: Float32Array, b: Float32Array) => { let d = 0; for (let i = 0; i < a.length; i++) d += a[i] * b[i]; return d; };
	if (dot(mergedVec, candVec) < MERGE_COVERAGE_FLOOR) return discard();
	if (matchVec && dot(mergedVec, matchVec) < MERGE_COVERAGE_FLOOR) return discard();

	// The model call above is a long await: another session's reflect, distill or
	// consolidate may have superseded the match meanwhile. Never fork its history.
	const won = db.transaction(() => {
		const changed = db.prepare(
			`UPDATE memories SET superseded_by = ?, updated_at = datetime('now') WHERE id = ? AND superseded_by IS NULL`
		).run(ins.id, match.id).changes;
		if (changed === 0) return false;
		db.prepare(`INSERT OR IGNORE INTO memory_links (source_id, target_id, link_type, confidence) VALUES (?, ?, 'refines', 1.0)`)
			.run(ins.id, match.id);
		recordSupersedeVersion(db, match.id, ins.id, 'capture-merge', 'expand');
		return true;
	})();
	return won ? ins.id : discard();
}
