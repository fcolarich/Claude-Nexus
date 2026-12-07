/**
 * Governance — automated confidence adjustment based on observed help-rate stats.
 *
 * governByHelpRate and retireNeverHelped are pure SQL, phase 4 of consolidateMemories().
 * Contradiction detection (phase 5) flags conflicts; a second model call decides
 * whether one side is outdated and supersedes it (DDR-20261019225703-8b supersedes DDR-005).
 */

import Database from 'better-sqlite3';
import { callModel, parseJsonLoose } from './llm.js';
import { retireMemory } from './retire.js';
import { recordSupersedeVersion } from './memory-versions.js';
import { getNexusConfig } from './config.js';

const judgeOn = () => getNexusConfig().feedback.judge === 'on';

export const MIN_EVALUATIONS = 5;
export const LOW_THRESHOLD = 0.3;
export const HIGH_THRESHOLD = 0.8;
export const CONFIDENCE_FLOOR = 0.1;
export const DEMOTE_FACTOR = 0.85;
export const REINFORCE_BUMP = 0.05;
export const DIVERGENCE_CONF = 0.3;
export const MAX_PAIRS_PER_RUN = 20;

export interface GovernResult {
	demoted: number;
	reinforced: number;
}

export interface ContradictionResult {
	contradictionsSuperseded: number;
	contradictionsFlagged: number;
	contradictionPairsChecked: number;
}

export type HaikuFn = (systemPrompt: string, userPrompt: string) => Promise<string>;

export function governByHelpRate(db: Database.Database): GovernResult {
	if (!judgeOn()) return { demoted: 0, reinforced: 0 };
	const rows = db.prepare(`
		SELECT id, title, confidence, use_count, help_count FROM memories
		WHERE review_status = 'approved' AND superseded_by IS NULL AND use_count >= ?
	`).all(MIN_EVALUATIONS) as { id: string; title: string; confidence: number; use_count: number; help_count: number }[];

	const demoteStmt = db.prepare(`
		UPDATE memories SET confidence = ?, use_count = 0, help_count = 0, updated_at = datetime('now')
		WHERE id = ?
	`);
	const reinforceStmt = db.prepare(`
		UPDATE memories SET confidence = ?, use_count = 0, help_count = 0,
			updated_at = datetime('now'), last_verified_at = datetime('now')
		WHERE id = ?
	`);
	const deadZoneStmt = db.prepare(`
		UPDATE memories SET use_count = 0, help_count = 0, updated_at = datetime('now')
		WHERE id = ?
	`);
	const diagnosticStmt = db.prepare(`
		INSERT INTO diagnostics (type, atom_id, message, details)
		VALUES ('stale', NULL, ?, ?)
	`);

	let demoted = 0;
	let reinforced = 0;

	const run = db.transaction(() => {
		for (const row of rows) {
			const helpRate = row.help_count / row.use_count;
			if (helpRate < LOW_THRESHOLD) {
				const confidence = Math.max(CONFIDENCE_FLOOR, row.confidence * DEMOTE_FACTOR);
				demoteStmt.run(confidence, row.id);
				// Surfacing artifact — same reused 'stale' diagnostics type the
				// contradiction pass writes, so demotions show up in nexus_health
				// without any change to that tool.
				diagnosticStmt.run(
					`Demoted for low help-rate: ${row.title}`,
					JSON.stringify({
						reason: 'low_help_rate',
						memory_id: row.id,
						old_confidence: row.confidence,
						new_confidence: confidence,
						use_count: row.use_count,
						help_count: row.help_count,
					}),
				);
				demoted++;
			} else if (helpRate > HIGH_THRESHOLD) {
				const confidence = Math.min(1.0, row.confidence + REINFORCE_BUMP);
				reinforceStmt.run(confidence, row.id);
				reinforced++;
			} else {
				deadZoneStmt.run(row.id);
			}
		}
	});
	run();

	return { demoted, reinforced };
}

export const NEVER_HELPED_MIN_JUDGED = 3;

/**
 * Floors memories that were judged at least NEVER_HELPED_MIN_JUDGED times and never
 * helped. At the floor a memory is effectively retired (below recall.min_confidence and
 * ranked last on the prompt path); each nexus_verify adds 0.1 back. Only verdicts
 * recorded after the memory was created count: distill repoints its sources' events
 * onto the merged row, and a rewrite deserves a fresh trial. The judged count is stored
 * so a restored memory is only re-floored after new not-helped verdicts arrive.
 */
export function retireNeverHelped(db: Database.Database): number {
	if (!judgeOn()) return 0;
	const rows = db.prepare(`
		SELECT m.id, m.title, m.confidence, COUNT(e.helped) AS judged
		FROM memories m JOIN recall_events e ON e.memory_id = m.id AND julianday(e.ts) >= julianday(m.created_at)
		WHERE m.review_status = 'approved' AND m.superseded_by IS NULL AND m.confidence > ?
		GROUP BY m.id
		HAVING COUNT(e.helped) >= ? AND SUM(e.helped = 1) = 0
	`).all(CONFIDENCE_FLOOR, NEVER_HELPED_MIN_JUDGED) as { id: string; title: string; confidence: number; judged: number }[];

	const lastJudged = db.prepare(`
		SELECT MAX(CAST(json_extract(details, '$.judged') AS INTEGER)) AS j FROM diagnostics
		WHERE type = 'stale' AND json_valid(details) AND json_extract(details, '$.reason') = 'never_helped'
			AND json_extract(details, '$.memory_id') = ?
	`);
	const floor = db.prepare(`UPDATE memories SET confidence = ?, updated_at = datetime('now') WHERE id = ?`);
	const diag = db.prepare(`INSERT INTO diagnostics (type, atom_id, message, details) VALUES ('stale', NULL, ?, ?)`);

	let retired = 0;
	db.transaction(() => {
		for (const r of rows) {
			const prev = (lastJudged.get(r.id) as { j: number | null }).j;
			if (prev !== null && prev >= r.judged) continue;
			floor.run(CONFIDENCE_FLOOR, r.id);
			diag.run(`Retired, never helped in ${r.judged} judged recalls: ${r.title}`,
				JSON.stringify({ reason: 'never_helped', memory_id: r.id, judged: r.judged, old_confidence: r.confidence }));
			retired++;
		}
	})();
	return retired;
}

export const DEAD_MIN_JUDGED = 5;
export type DeadWeightReason = 'never_helped' | 'unreviewed';

/** Live memories that cost recall space and earn nothing. A memory matching several rules is reported once, in rule order. */
export function findDeadWeight(db: Database.Database): { id: string; title: string; reason: DeadWeightReason }[] {
	const seen = new Set<string>();
	const out: { id: string; title: string; reason: DeadWeightReason }[] = [];
	const collect = (rows: { id: string; title: string }[], reason: DeadWeightReason) => {
		for (const r of rows) {
			if (seen.has(r.id)) continue;
			seen.add(r.id);
			out.push({ id: r.id, title: r.title, reason });
		}
	};
	if (judgeOn()) collect(db.prepare(`
		SELECT m.id, m.title
		FROM memories m JOIN recall_events e ON e.memory_id = m.id AND julianday(e.ts) >= julianday(m.created_at)
		WHERE m.superseded_by IS NULL AND m.confidence <= ?
		GROUP BY m.id
		HAVING COUNT(e.helped) >= ? AND COALESCE(SUM(e.helped = 1), 0) = 0
	`).all(CONFIDENCE_FLOOR, DEAD_MIN_JUDGED) as { id: string; title: string }[], 'never_helped');
	// No rule for never-recalled memories: non-use is not irrelevance, recall is query-driven (DDR-20261019225703-8b).
	collect(db.prepare(`
		SELECT m.id, m.title FROM memories m
		WHERE m.superseded_by IS NULL AND m.review_status = 'pending'
			AND julianday(m.created_at) < julianday('now', '-30 days')
	`).all() as { id: string; title: string }[], 'unreviewed');
	return out;
}

export function retireDeadWeight(db: Database.Database, opts: { dryRun?: boolean } = {}):
	{ neverHelped: number; unreviewed: number; ids: string[] } {
	const found = findDeadWeight(db);
	const res = { neverHelped: 0, unreviewed: 0, ids: [] as string[] };
	const diag = db.prepare(`INSERT INTO diagnostics (type, atom_id, message, details) VALUES ('stale', NULL, ?, ?)`);
	for (const r of found) {
		if (!opts.dryRun) {
			const { retired } = retireMemory(db, r.id, 'dead-weight', r.reason);
			if (retired.length === 0) continue;
			diag.run(`Retired as dead weight (${r.reason}): ${r.title}`, JSON.stringify({ reason: r.reason, memory_id: r.id }));
		}
		res.ids.push(r.id);
		if (r.reason === 'never_helped') res.neverHelped++;
		else res.unreviewed++;
	}
	return res;
}

interface ContradictionCandidate {
	source_id: string;
	target_id: string;
	m1_title: string;
	m1_body: string;
	m1_confidence: number;
	m1_decay_class: string;
	m2_title: string;
	m2_body: string;
	m2_confidence: number;
	m2_decay_class: string;
	m1_created_at: string;
	m2_created_at: string;
}

// Shared existence check: does a 'stale' diagnostic already exist whose
// details.reason='contradiction' and details.memory_ids sorted-matches pairIds?
// Used by both the confirmed-write path and self-heal re-derivation.
function contradictionDiagnosticExists(db: Database.Database, pairIds: string[]): boolean {
	const sortedPair = [...pairIds].sort().join('|');
	const existing = db.prepare(`
		SELECT details FROM diagnostics
		WHERE type = 'stale' AND details LIKE '%"reason":"contradiction"%'
	`).all() as { details: string | null }[];
	return existing.some((row) => {
		if (!row.details) return false;
		try {
			const d = JSON.parse(row.details) as { memory_ids?: string[] };
			return Array.isArray(d.memory_ids) && [...d.memory_ids].sort().join('|') === sortedPair;
		} catch {
			return false;
		}
	});
}

// Self-heal: re-derives 'stale' contradiction diagnostics for any confirmed
// 'contradicts' pair whose diagnostic was lost (e.g. decay.ts wiping all
// 'stale' diagnostics). Runs every call; idempotent via the existence check.
function selfHealContradictionDiagnostics(db: Database.Database): void {
	const pairs = db.prepare(`
		SELECT DISTINCT l.source_id AS source_id, l.target_id AS target_id,
			m1.title AS m1_title, m2.title AS m2_title
		FROM memory_links l
		JOIN memories m1 ON l.source_id = m1.id
		JOIN memories m2 ON l.target_id = m2.id
		WHERE l.link_type = 'contradicts' AND l.source_id < l.target_id
	`).all() as { source_id: string; target_id: string; m1_title: string; m2_title: string }[];

	const heal = db.transaction(() => {
		for (const p of pairs) {
			const pairIds = [p.source_id, p.target_id];
			if (contradictionDiagnosticExists(db, pairIds)) continue;

			db.prepare(`
				INSERT INTO diagnostics (type, atom_id, message, details)
				VALUES ('stale', NULL, ?, ?)
			`).run(
				`Contradiction candidate: ${p.m1_title} vs ${p.m2_title}`,
				JSON.stringify({
					reason: 'contradiction',
					memory_ids: pairIds,
					haiku_reason: '(re-derived, original reason lost)',
				}),
			);
		}
	});
	heal();
}

export async function detectContradictions(
	db: Database.Database,
	haikuFn: HaikuFn = callModel
): Promise<ContradictionResult> {
	const candidates = db.prepare(`
		SELECT
			l.source_id AS source_id, l.target_id AS target_id,
			m1.title AS m1_title, m1.body AS m1_body, m1.confidence AS m1_confidence, m1.decay_class AS m1_decay_class,
			m2.title AS m2_title, m2.body AS m2_body, m2.confidence AS m2_confidence, m2.decay_class AS m2_decay_class,
			m1.created_at AS m1_created_at, m2.created_at AS m2_created_at
		FROM memory_links l
		JOIN memories m1 ON l.source_id = m1.id
		JOIN memories m2 ON l.target_id = m2.id
		WHERE l.link_type = 'related'
			AND m1.review_status = 'approved' AND m2.review_status = 'approved'
			AND m1.superseded_by IS NULL AND m2.superseded_by IS NULL
			AND m1.scope = m2.scope
			AND (m1.project IS m2.project)
			AND (ABS(m1.confidence - m2.confidence) > ? OR m1.decay_class != m2.decay_class)
			AND NOT EXISTS (
				SELECT 1 FROM memory_links c
				WHERE c.link_type = 'contradicts'
					AND (
						(c.source_id = l.source_id AND c.target_id = l.target_id)
						OR (c.source_id = l.target_id AND c.target_id = l.source_id)
					)
			)
		ORDER BY l.created_at ASC
		LIMIT ?
	`).all(DIVERGENCE_CONF, MAX_PAIRS_PER_RUN) as ContradictionCandidate[];

	let contradictionsFlagged = 0;
	let contradictionPairsChecked = 0;
	let contradictionsSuperseded = 0;

	for (const c of candidates) {
		contradictionPairsChecked++;
		try {
			const systemPrompt = 'You are checking whether two memory entries assert genuinely incompatible facts. ' +
				'Respond with strict JSON only: {"conflict": boolean, "reason": string}.';
			const userPrompt = [
				`Memory 1 (id: ${c.source_id}):`,
				`Title: ${c.m1_title}`,
				`Body: ${c.m1_body}`,
				`Confidence: ${c.m1_confidence}, decay_class: ${c.m1_decay_class}`,
				'',
				`Memory 2 (id: ${c.target_id}):`,
				`Title: ${c.m2_title}`,
				`Body: ${c.m2_body}`,
				`Confidence: ${c.m2_confidence}, decay_class: ${c.m2_decay_class}`,
			].join('\n');

			const response = await haikuFn(systemPrompt, userPrompt);

			const parsed = parseJsonLoose(response);
			if (
				typeof parsed !== 'object' || parsed === null ||
				typeof (parsed as { conflict?: unknown }).conflict !== 'boolean'
			) {
				continue;
			}

			const conflict = (parsed as { conflict: boolean }).conflict;
			if (conflict) {
				const haikuReason = typeof (parsed as { reason?: unknown }).reason === 'string'
					? (parsed as { reason: string }).reason
					: '';

				// Wrapped in a transaction: both directional links and the diagnostic
				// commit atomically, so a mid-write crash can never leave one
				// direction persisted without the other (which the shortlist's
				// bidirectional NOT EXISTS would then treat as already-flagged
				// forever, permanently losing the missing direction).
				const writeContradiction = db.transaction(() => {
					db.prepare(`
						INSERT OR IGNORE INTO memory_links (source_id, target_id, link_type, confidence)
						VALUES (?, ?, 'contradicts', 1.0)
					`).run(c.source_id, c.target_id);
					db.prepare(`
						INSERT OR IGNORE INTO memory_links (source_id, target_id, link_type, confidence)
						VALUES (?, ?, 'contradicts', 1.0)
					`).run(c.target_id, c.source_id);

					const alreadyFlagged = contradictionDiagnosticExists(db, [c.source_id, c.target_id]);

					if (!alreadyFlagged) {
						db.prepare(`
							INSERT INTO diagnostics (type, atom_id, message, details)
							VALUES ('stale', NULL, ?, ?)
						`).run(
							`Contradiction candidate: ${c.m1_title} vs ${c.m2_title}`,
							JSON.stringify({ reason: 'contradiction', memory_ids: [c.source_id, c.target_id], haiku_reason: haikuReason }),
						);
					}
				});
				writeContradiction();

				contradictionsFlagged++;
				if (await resolveContradiction(db, c, haikuFn)) contradictionsSuperseded++;
			}
		} catch {
			continue;
		}
	}

	selfHealContradictionDiagnostics(db);

	return { contradictionsFlagged, contradictionPairsChecked, contradictionsSuperseded };
}

/**
 * Second, separate judgement: is one side of a confirmed conflict simply outdated?
 * Conflict detection alone is not enough to retire a memory (DDR-005's false-positive
 * concern), so the model must name a loser; "none" leaves both live and flagged.
 */
async function resolveContradiction(db: Database.Database, c: ContradictionCandidate, haikuFn: HaikuFn): Promise<boolean> {
	const systemPrompt = 'Two memory entries were found to conflict. Decide whether one is outdated and should be ' +
		'replaced by the other (e.g. the project changed, or one is a later correction). Answer "none" unless one is ' +
		'clearly superseded. Respond with strict JSON only: {"supersede": "1" | "2" | "none", "reason": string}. ' +
		'"1" means memory 1 is outdated and memory 2 replaces it.';
	const userPrompt = [
		`Memory 1 (created ${c.m1_created_at}):`, `Title: ${c.m1_title}`, `Body: ${c.m1_body}`, '',
		`Memory 2 (created ${c.m2_created_at}):`, `Title: ${c.m2_title}`, `Body: ${c.m2_body}`,
	].join('\n');
	let verdict: unknown;
	try {
		verdict = (parseJsonLoose(await haikuFn(systemPrompt, userPrompt)) as { supersede?: unknown } | null)?.supersede;
	} catch {
		return false;
	}
	if (verdict !== '1' && verdict !== '2') return false;
	const [loser, winner] = verdict === '1' ? [c.source_id, c.target_id] : [c.target_id, c.source_id];
	return db.transaction(() => {
		const changed = db.prepare(
			`UPDATE memories SET superseded_by = @winner, updated_at = datetime('now')
			 WHERE id = @loser AND superseded_by IS NULL
				AND (SELECT superseded_by FROM memories WHERE id = @winner) IS NULL`
		).run({ winner, loser }).changes;
		if (changed > 0) {
			recordSupersedeVersion(db, loser, winner, 'governance', 'contradiction');
			db.prepare(`INSERT OR IGNORE INTO memory_links (source_id, target_id, link_type, confidence) VALUES (?, ?, 'supersedes', 1.0)`)
				.run(winner, loser);
		}
		return changed > 0;
	})();
}

/** Live memories past their stale_after date: hidden from recall, awaiting a human verify or retire. */
export function findExpiredMemories(db: Database.Database, limit = 20): { count: number; ids: string[] } {
	const where = `superseded_by IS NULL AND stale_after IS NOT NULL AND julianday(stale_after) <= julianday('now')`;
	const count = (db.prepare(`SELECT COUNT(*) AS c FROM memories WHERE ${where}`).get() as { c: number }).c;
	const ids = (db.prepare(`SELECT id FROM memories WHERE ${where} ORDER BY stale_after LIMIT ?`).all(limit) as { id: string }[]).map(r => r.id);
	return { count, ids };
}
