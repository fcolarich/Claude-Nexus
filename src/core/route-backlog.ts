import type Database from 'better-sqlite3';
import { basename } from 'node:path';
import { writeInboxEntry, type WriteOpts } from '../capture/inbox.js';
import { ROUTE_KINDS, renderPromptSection } from '../capture/routing-policy.js';
import { parseJsonLoose } from './llm.js';
import { retireMemory } from './retire.js';

/**
 * One-off sweep of the existing memory backlog into the routing pipeline. Selection and
 * apply live here; the model call and the file IO are in scripts/route-backlog.mjs.
 * Plan mode classifies and writes a plan; apply consumes that plan verbatim.
 */

export interface BacklogRow {
	id: string;
	title: string;
	body: string;
	memory_type: string;
	scope: string;
	project: string | null;
	promotion_target: string;
	source_session_id: string | null;
	sig: string;
}

export type Verdict =
	| { id: string; action: 'route'; kind: string; title: string; body: string; unity_version?: string; reason?: string }
	| { id: string; action: 'keep'; reason?: string }
	| { id: string; action: 'drop'; reason: string };

export type PlanItem =
	| { type: 'route'; kind: string; repo: string; repo_path: string; project_slug: string; title: string; body: string; unity_version?: string; memory_ids: string[] }
	| { type: 'drop'; id: string; reason: string }
	| { type: 'keep'; id: string };

export interface Plan {
	meta: { createdAt: string; rows: Record<string, string> };
	items: PlanItem[];
}

/** Archivist capacity assumed per nightly run, for the runs-needed estimate. */
export const ENTRIES_PER_RUN = 40;

/** Live, unrouted rows. Flagged (promotion_target set) first, then oldest first. */
export function selectBacklog(db: Database.Database, opts: { limit?: number; project?: string; skip?: Set<string> } = {}): BacklogRow[] {
	const where = ['superseded_by IS NULL', `review_status != 'rejected'`, 'routed_at IS NULL'];
	const params: unknown[] = [];
	if (opts.project) { where.push('project = ?'); params.push(opts.project); }
	const rows = db.prepare(`
		SELECT id, title, body, memory_type, scope, project, promotion_target, source_session_id,
		       COALESCE(content_hash, '') || '|' || COALESCE(updated_at, '') AS sig
		FROM memories WHERE ${where.join(' AND ')}
		ORDER BY (promotion_target != 'none') DESC, created_at ASC, id ASC
	`).all(...params) as BacklogRow[];
	const out = opts.skip ? rows.filter((r) => !opts.skip!.has(r.id)) : rows;
	return opts.limit ? out.slice(0, opts.limit) : out;
}

// ───────────────────────────── classification ─────────────────────────────

export const CLASSIFY_SYSTEM = `You sort an existing pile of memories (notes saved from past coding sessions) into the places they belong. Most of them should not stay memories.

${renderPromptSection()}

For each numbered memory choose one action:
- route: it belongs in a route kind above. Rewrite it as a complete, self-contained entry: title (under 60 characters) and body (terse, with the evidence). For unity-knowledge generalize it: no project names, no project-specific types.
- keep: it is a real memory (gotcha, preference, dead-end or tool-quirk) that will still bite later.
- drop: rules 1, 2 or 4 apply, or it is a pointer ("-> ADR-NNN", "see file X") that only says where something lives, or it is narration, a fixed bug, outdated, or derivable from the code. Give the reason in one sentence.

Being unsure is never a reason to drop: when unsure whether a memory is worth keeping, choose keep (or route when it fits a route kind).

Reply with a JSON array only, one object per memory, no prose and no fences:
[{"id": <number>, "action": "route", "kind": "<route kind>", "title": "...", "body": "...", "unity_version": "<optional>", "reason": "..."}, {"id": <number>, "action": "keep"}, {"id": <number>, "action": "drop", "reason": "..."}]`;

export function buildClassifyPrompt(batch: BacklogRow[]): string {
	const list = batch.map((m, i) => `${i + 1}. [${m.memory_type}, ${m.scope}${m.project ? `, ${m.project}` : ''}${m.promotion_target !== 'none' ? `, flagged ${m.promotion_target}` : ''}] ${m.title}\n   ${m.body.replace(/\s+/g, ' ')}`).join('\n');
	return `Memories to sort:\n\n${list}\n\nReply with the JSON array only.`;
}

/** Map a model reply back to the batch. A row with a missing or invalid verdict is left out: it is classified again next run. */
export function parseVerdicts(raw: string, batch: BacklogRow[]): Verdict[] {
	const parsed = parseJsonLoose(raw);
	if (!Array.isArray(parsed)) return [];
	const out: Verdict[] = [];
	const seen = new Set<string>();
	for (const v of parsed) {
		const o = v as Record<string, unknown>;
		const row = batch[Number(o?.id) - 1];
		if (!row || seen.has(row.id)) continue;
		if (o.action === 'keep') { out.push({ id: row.id, action: 'keep', reason: typeof o.reason === 'string' ? o.reason : undefined }); seen.add(row.id); }
		else if (o.action === 'drop' && typeof o.reason === 'string' && o.reason.trim()) { out.push({ id: row.id, action: 'drop', reason: o.reason.trim() }); seen.add(row.id); }
		else if (o.action === 'route' && typeof o.kind === 'string' && ROUTE_KINDS.includes(o.kind)) {
			const title = typeof o.title === 'string' && o.title.trim() ? o.title.trim() : row.title;
			const body = typeof o.body === 'string' && o.body.trim() ? o.body.trim() : row.body;
			out.push({ id: row.id, action: 'route', kind: o.kind, title, body, unity_version: typeof o.unity_version === 'string' && o.unity_version.trim() ? o.unity_version.trim() : undefined, reason: typeof o.reason === 'string' ? o.reason : undefined });
			seen.add(row.id);
		}
	}
	return out;
}

// ───────────────────────────── clustering and plan ─────────────────────────────

const tokens = (s: string) => new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3));
const jaccard = (a: Set<string>, b: Set<string>) => {
	let inter = 0;
	for (const t of a) if (b.has(t)) inter++;
	return inter / (a.size + b.size - inter || 1);
};

export interface RepoInfo { repo: string; repo_path: string; project_slug: string }

/** Group route verdicts by repo and kind, merge near-duplicates (token overlap) into one entry per topic. */
export function buildPlan(rows: BacklogRow[], verdicts: Verdict[], repoOf: (row: BacklogRow) => RepoInfo, now = new Date(), threshold = 0.55): Plan {
	const byId = new Map(rows.map((r) => [r.id, r]));
	const items: PlanItem[] = [];
	const groups = new Map<string, { info: RepoInfo; kind: string; members: Extract<Verdict, { action: 'route' }>[] }>();
	for (const v of verdicts) {
		const row = byId.get(v.id);
		if (!row) continue;
		if (v.action === 'drop') items.push({ type: 'drop', id: v.id, reason: v.reason });
		else if (v.action === 'keep') items.push({ type: 'keep', id: v.id });
		else {
			const info = repoOf(row);
			const key = `${v.kind === 'unity-knowledge' ? 'UnityKB' : info.repo_path}|${v.kind}`;
			const g = groups.get(key) ?? { info, kind: v.kind, members: [] };
			g.members.push(v);
			groups.set(key, g);
		}
	}
	for (const g of groups.values()) {
		const clusters: { members: typeof g.members; toks: Set<string> }[] = [];
		for (const m of g.members) {
			const t = tokens(`${m.title} ${m.body}`);
			const hit = clusters.find((c) => jaccard(c.toks, t) >= threshold);
			if (hit) { hit.members.push(m); for (const w of t) hit.toks.add(w); } else clusters.push({ members: [m], toks: t });
		}
		for (const c of clusters) {
			const lead = [...c.members].sort((a, b) => b.body.length - a.body.length)[0];
			const others = c.members.filter((m) => m !== lead).map((m) => m.title).slice(0, 5);
			items.push({
				type: 'route', kind: g.kind, repo: g.info.repo, repo_path: g.info.repo_path, project_slug: g.info.project_slug,
				title: lead.title, body: others.length ? `${lead.body}\n\nAlso seen: ${others.join('; ')}.` : lead.body,
				unity_version: c.members.map((m) => m.unity_version).find(Boolean),
				memory_ids: c.members.map((m) => m.id),
			});
		}
	}
	return { meta: { createdAt: now.toISOString(), rows: Object.fromEntries(rows.filter((r) => verdicts.some((v) => v.id === r.id)).map((r) => [r.id, r.sig])) }, items };
}

export function summarizePlan(plan: Plan) {
	const routes = plan.items.filter((i): i is Extract<PlanItem, { type: 'route' }> => i.type === 'route');
	const byKind: Record<string, number> = {};
	for (const r of routes) byKind[r.kind] = (byKind[r.kind] ?? 0) + 1;
	return {
		memories: Object.keys(plan.meta.rows).length,
		entries: routes.length,
		byKind,
		drops: plan.items.filter((i) => i.type === 'drop').length,
		keeps: plan.items.filter((i) => i.type === 'keep').length,
		archivistRuns: Math.ceil(routes.length / ENTRIES_PER_RUN),
	};
}

export function planToJsonl(plan: Plan): string {
	return [JSON.stringify({ type: 'meta', ...plan.meta }), ...plan.items.map((i) => JSON.stringify(i))].join('\n') + '\n';
}

export function planFromJsonl(text: string): Plan {
	const lines = text.split('\n').filter(Boolean).map((l) => JSON.parse(l));
	const meta = lines.find((l) => l.type === 'meta');
	if (!meta) throw new Error('plan has no meta line');
	return { meta: { createdAt: meta.createdAt, rows: meta.rows }, items: lines.filter((l) => l.type !== 'meta') };
}

// ───────────────────────────── apply ─────────────────────────────

export interface ApplyResult { entries: number; spooled: number; retired: number; stamped: number }

/**
 * Apply a plan without any model call. Refuses when a planned row changed or disappeared since
 * the plan was made. Inbox entries are written first (content-addressed names make a re-run safe),
 * then drop-class rows are retired and the rest stamped.
 */
export function applyPlan(db: Database.Database, plan: Plan, opts: { inbox?: WriteOpts; now?: Date } = {}): ApplyResult {
	const hashOf = db.prepare(`SELECT COALESCE(content_hash, '') AS h FROM memories WHERE id = ? AND superseded_by IS NULL`);
	const changed = Object.entries(plan.meta.rows).filter(([id, s]) => (hashOf.get(id) as { h: string } | undefined)?.h !== s.split('|')[0]).map(([id]) => id);
	if (changed.length) throw new Error(`${changed.length} planned row(s) changed or were retired since the plan (e.g. ${changed.slice(0, 5).join(', ')}); re-run plan mode`);

	let entries = 0;
	let spooled = 0;
	for (const it of plan.items) {
		if (it.type !== 'route') continue;
		const r = writeInboxEntry({
			kind: it.kind, repo: it.repo || basename(it.repo_path) || '_unassigned', repo_path: it.repo_path, project_slug: it.project_slug,
			source: 'backlog', created: (opts.now ?? new Date()).toISOString(), title: it.title, body: it.body,
			memory_ids: it.memory_ids, unity_version: it.unity_version,
		}, opts.inbox);
		entries++;
		if (r.status === 'spooled') spooled++;
	}

	let retired = 0;
	let stamped = 0;
	const stamp = db.prepare(`UPDATE memories SET routed_at = datetime('now') WHERE id = ?`);
	for (const it of plan.items) {
		if (it.type === 'drop') retired += retireMemory(db, it.id, 'backlog-drop', it.reason).retired.length;
		else if (it.type === 'keep') stamped += stamp.run(it.id).changes;
		else for (const id of it.memory_ids) stamped += stamp.run(id).changes;
	}
	return { entries, spooled, retired, stamped };
}
