/**
 * Recompute confidence of live approved memories from evidence instead of the
 * extractor's self-rating (FEAT-20261104001443-5f).
 *
 *   confidence = min(1, base + remember.helped_bump * helped_verdicts)
 *   base       = remember.start_confidence  for deliberate memories
 *                capture.start_confidence   for auto-captured ones
 *   A merge product (distill / expand: has superseded predecessors) takes the max
 *   base of its predecessors, so a rewrite never launders confidence.
 *
 * Deliberate = from_correction = 1, or a root memory with source_session_id NULL
 * (nexus_remember / daemon /remember / remember_batch write no session; distill
 * merges also write none but always have predecessors, so they are not roots).
 *
 * With feedback.judge on, governance is evidence too: a memory with judged verdicts
 * and zero helped keeps min(current, computed), so demotions and never-helped floors
 * survive. With it off (ADR-20261207132014-c1) verdicts demote nothing, so neither.
 *
 * --only-demoted touches only memories governByHelpRate demoted (low_help_rate
 * diagnostics) and only raises them: those demotions ran on near-chance judge
 * verdicts and survived the first rescore through the clause above
 * (BUG-20261208034716-de). Memories with a dead_refs demotion are skipped and
 * listed; that demotion is real. Reverted diagnostics become low_help_rate_reverted.
 *
 * DRY RUN BY DEFAULT. --apply writes (a VACUUM INTO snapshot is printed first).
 * Usage: node scripts/rescore-confidence.mjs [--apply] [--only-demoted] [--db PATH]
 *        [--captured 0.6] [--deliberate 0.9] [--bump 0.05]
 */
import { openDatabase } from '../dist/core/database.js';
import { getNexusConfig } from '../dist/core/config.js';
import { homedir } from 'node:os';
import { join } from 'node:path';

const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); return i === -1 ? null : args[i + 1]; };
const apply = args.includes('--apply');
const cfg = getNexusConfig();
const capturedStart = Number(flag('--captured') ?? cfg.capture.start_confidence);
const deliberateStart = Number(flag('--deliberate') ?? cfg.remember.start_confidence);
const bump = Number(flag('--bump') ?? cfg.remember.helped_bump);
const dbPath = flag('--db') ?? undefined;
const db = openDatabase(dbPath);

const all = db.prepare(`SELECT id, confidence, source_session_id, from_correction, superseded_by, review_status FROM memories`).all();
const byId = new Map(all.map((m) => [m.id, m]));
const preds = new Map();
for (const m of all) if (m.superseded_by) (preds.get(m.superseded_by) ?? preds.set(m.superseded_by, []).get(m.superseded_by)).push(m.id);

const baseMemo = new Map();
const base = (id, seen = new Set()) => {
	if (baseMemo.has(id)) return baseMemo.get(id);
	const m = byId.get(id);
	const ps = (preds.get(id) ?? []).filter((p) => !seen.has(p));
	let b;
	if (ps.length) { seen.add(id); b = Math.max(...ps.map((p) => base(p, seen))); }
	else b = m.from_correction === 1 || m.source_session_id === null ? deliberateStart : capturedStart;
	if (m.from_correction === 1) b = Math.max(b, deliberateStart);
	baseMemo.set(id, b);
	return b;
};

const ev = new Map(db.prepare(`SELECT memory_id, COUNT(helped) judged, COALESCE(SUM(helped = 1), 0) helps FROM recall_events GROUP BY memory_id`).all().map((r) => [r.memory_id, r]));

const judgeOn = cfg.feedback.judge === 'on';
const onlyDemoted = args.includes('--only-demoted');
const reasonIds = (reason) => new Set(db.prepare(
	`SELECT DISTINCT json_extract(details, '$.memory_id') id FROM diagnostics WHERE json_valid(details) AND json_extract(details, '$.reason') = ?`,
).all(reason).map((r) => r.id));
const demoted = onlyDemoted ? reasonIds('low_help_rate') : null;
const deadRefs = onlyDemoted ? reasonIds('dead_refs') : null;
const skippedDeadRefs = [];

const live = all.filter((m) => m.review_status === 'approved' && m.superseded_by === null && (!demoted || demoted.has(m.id)));
const changes = [];
for (const m of live) {
	if (deadRefs?.has(m.id)) { skippedDeadRefs.push(m.id); continue; }
	const e = ev.get(m.id) ?? { judged: 0, helps: 0 };
	const computed = Math.min(1, base(m.id) + bump * e.helps);
	const next = onlyDemoted ? Math.max(m.confidence, computed)
		: judgeOn && e.judged > 0 && e.helps === 0 ? Math.min(m.confidence, computed) : computed;
	const deliberate = base(m.id) === deliberateStart && deliberateStart !== capturedStart;
	changes.push({ id: m.id, old: m.confidence, next, deliberate });
}

const bucket = (v) => v >= 0.95 ? '>=0.95' : v >= 0.85 ? '0.85-0.95' : v >= 0.7 ? '0.70-0.85' : v >= 0.5 ? '0.50-0.70' : v >= 0.35 ? '0.35-0.50' : '<0.35';
const dist = (key) => {
	const d = {};
	for (const c of changes) d[bucket(c[key])] = (d[bucket(c[key])] ?? 0) + 1;
	return d;
};
const avg = (xs) => xs.length ? (xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(3) : 'n/a';
console.log(`live approved: ${changes.length}  (deliberate ${changes.filter((c) => c.deliberate).length}, captured ${changes.filter((c) => !c.deliberate).length})`);
console.log('params:', { capturedStart, deliberateStart, bump });
console.log('before', dist('old'), 'avg', avg(changes.map((c) => c.old)));
console.log('after ', dist('next'), 'avg', avg(changes.map((c) => c.next)));
for (const [label, sel] of [['deliberate', true], ['captured', false]]) {
	const sub = changes.filter((c) => c.deliberate === sel);
	console.log(`${label}: avg ${avg(sub.map((c) => c.old))} -> ${avg(sub.map((c) => c.next))}`);
}

const changed = changes.filter((c) => Math.abs(c.next - c.old) > 1e-9);
console.log(`would change: ${changed.length}`);
if (onlyDemoted) {
	console.log(`demoted ids: ${demoted.size}, live approved: ${live.length}, skipped (dead_refs): ${skippedDeadRefs.length}${skippedDeadRefs.length ? ` ${skippedDeadRefs.join(', ')}` : ''}`);
}

if (!apply) { console.log('dry run — pass --apply to write'); process.exit(0); }
const snap = join(homedir(), '.claude', 'tmp', `rescore-confidence-${Date.now()}.db`).replace(/\\/g, '/');
db.prepare('VACUUM INTO ?').run(snap);
console.log('snapshot:', snap);
const upd = db.prepare(`UPDATE memories SET confidence = ? WHERE id = ?`);
const markReverted = db.prepare(
	`UPDATE diagnostics SET details = json_set(details, '$.reason', 'low_help_rate_reverted')
	 WHERE json_valid(details) AND json_extract(details, '$.reason') = 'low_help_rate' AND json_extract(details, '$.memory_id') = ?`,
);
db.transaction(() => {
	for (const c of changed) {
		upd.run(c.next, c.id);
		if (onlyDemoted) markReverted.run(c.id);
	}
})();
console.log('applied');
