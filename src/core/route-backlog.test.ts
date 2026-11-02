import { describe, it, expect } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, initializeSchema } from './database.js';
import {
	applyPlan, buildPlan, parseVerdicts, planFromJsonl, planToJsonl, selectBacklog, summarizePlan,
	type BacklogRow, type RepoInfo, type Verdict,
} from './route-backlog.js';

function freshDb() {
	const db = openDatabase(':memory:');
	initializeSchema(db);
	return db;
}

function add(db: ReturnType<typeof freshDb>, id: string, over: { flagged?: boolean; status?: string; supersededBy?: string; routed?: boolean; created?: string; project?: string } = {}) {
	db.prepare(`
		INSERT INTO memories (id, title, body, memory_type, review_status, content_hash, promotion_target, project, created_at, updated_at, routed_at)
		VALUES (?, ?, ?, 'insight', ?, ?, ?, ?, ?, ?, ?)
	`).run(id, `title ${id}`, `body of ${id}`, over.status ?? 'approved', `h-${id}`, over.flagged ? 'adr' : 'none', over.project ?? 'p', over.created ?? '2026-10-01 00:00:00', '2026-10-01 00:00:00', over.routed ? '2026-10-02 00:00:00' : null);
	if (over.supersededBy) db.prepare(`UPDATE memories SET superseded_by = ? WHERE id = ?`).run(over.supersededBy, id);
}

const repoOf = (row: BacklogRow): RepoInfo => ({ repo: row.project === 'unity' ? 'unity-proj' : 'my-repo', repo_path: row.project === 'unity' ? 'C:/Fran/unity-proj' : 'C:/Fran/my-repo', project_slug: row.project ?? '' });

describe('selectBacklog', () => {
	it('takes live unrouted rows only, flagged first, and honors skip and limit', () => {
		const db = freshDb();
		add(db, 'live-old', { created: '2026-09-01 00:00:00' });
		add(db, 'live-flagged', { flagged: true, created: '2026-10-05 00:00:00' });
		add(db, 'rejected', { status: 'rejected' });
		add(db, 'routed', { routed: true });
		add(db, 'new');
		add(db, 'old-dup', { supersededBy: 'new' });
		expect(selectBacklog(db).map((r) => r.id)).toEqual(['live-flagged', 'live-old', 'new']);
		expect(selectBacklog(db, { skip: new Set(['live-old']) }).map((r) => r.id)).toEqual(['live-flagged', 'new']);
		expect(selectBacklog(db, { limit: 1 }).map((r) => r.id)).toEqual(['live-flagged']);
		db.close();
	});
});

describe('parseVerdicts', () => {
	const batch = [1, 2, 3, 4].map((n) => ({ id: `m${n}`, title: `t${n}`, body: `b${n}`, memory_type: 'insight', scope: 'project', project: 'p', promotion_target: 'none', source_session_id: null, sig: 's' })) as BacklogRow[];

	it('maps numbers back to ids, falls back to the original text, and ignores invalid rows', () => {
		const out = parseVerdicts(JSON.stringify([
			{ id: 1, action: 'route', kind: 'bug', title: 'New title', body: 'Better body' },
			{ id: 2, action: 'route', kind: 'bug' },
			{ id: 3, action: 'drop' },
			{ id: 4, action: 'route', kind: 'gotcha', title: 'x', body: 'y' },
			{ id: 9, action: 'keep' },
		]), batch);
		expect(out.map((v) => [v.id, v.action])).toEqual([['m1', 'route'], ['m2', 'route']]);
		expect(out[1]).toMatchObject({ title: 't2', body: 'b2' });
	});
});

describe('buildPlan', () => {
	const rows = (ids: string[], project = 'p') => ids.map((id) => ({ id, title: id, body: id, memory_type: 'insight', scope: 'project', project, promotion_target: 'none', source_session_id: null, sig: `s-${id}` })) as BacklogRow[];
	const route = (id: string, kind: string, title: string, body: string): Verdict => ({ id, action: 'route', kind, title, body });

	it('merges near-duplicates of the same repo and kind into one entry carrying all memory ids, and never merges across kinds', () => {
		const plan = buildPlan(rows(['a', 'b', 'c', 'd']), [
			route('a', 'bug', 'Night camera aspect lost', 'night camera aspect lost after targetTexture swap on resize'),
			route('b', 'bug', 'Night camera aspect reset', 'night camera aspect reset after targetTexture swap on resize'),
			route('c', 'bug', 'Blood queue clear', 'blood queue clear uses IsCompleted without Complete'),
			route('d', 'feature', 'Night camera aspect lost', 'night camera aspect lost after targetTexture swap on resize'),
		], repoOf);
		const routes = plan.items.filter((i) => i.type === 'route') as Extract<(typeof plan.items)[number], { type: 'route' }>[];
		expect(routes).toHaveLength(3);
		const merged = routes.find((r) => r.memory_ids.length === 2)!;
		expect(merged.memory_ids.sort()).toEqual(['a', 'b']);
		expect(merged.body).toContain('Also seen');
		expect(routes.filter((r) => r.kind === 'feature')).toHaveLength(1);
	});

	it('puts every unity-knowledge item in one group regardless of repo', () => {
		const plan = buildPlan([...rows(['u1'], 'unity'), ...rows(['u2'], 'p')], [
			route('u1', 'unity-knowledge', 'HDRP decal no affectNormal', 'hdrp decal output has no affectnormal or affectemissive option'),
			route('u2', 'unity-knowledge', 'HDRP decal has no affectNormal', 'hdrp decal output has no affectnormal or affectemissive option'),
		], repoOf);
		expect(plan.items.filter((i) => i.type === 'route')).toHaveLength(1);
	});

	it('summarizes entry counts per kind and the archivist runs needed, and round-trips through jsonl', () => {
		const plan = buildPlan(rows(['a', 'b', 'c']), [route('a', 'bug', 'A', 'alpha alpha alpha'), { id: 'b', action: 'drop', reason: 'fixed' }, { id: 'c', action: 'keep' }], repoOf);
		expect(summarizePlan(plan)).toEqual({ memories: 3, entries: 1, byKind: { bug: 1 }, drops: 1, keeps: 1, archivistRuns: 1 });
		expect(planFromJsonl(planToJsonl(plan))).toEqual(plan);
	});
});

describe('applyPlan', () => {
	const setup = () => {
		const db = freshDb();
		['route-a', 'route-b', 'drop-a', 'keep-a', 'untouched'].forEach((id) => add(db, id));
		const batch = selectBacklog(db);
		const plan = buildPlan(batch.filter((r) => r.id !== 'untouched'), [
			{ id: 'route-a', action: 'route', kind: 'bug', title: 'A bug', body: 'something fails on load' },
			{ id: 'route-b', action: 'route', kind: 'feature', title: 'A feature', body: 'would be nice to have' },
			{ id: 'drop-a', action: 'drop', reason: 'fixed already' },
			{ id: 'keep-a', action: 'keep' },
		], repoOf);
		const root = join(mkdtempSync(join(tmpdir(), 'bl-inbox-')), 'inbox');
		const inbox = { root, spool: root + '-spool' };
		return { db, plan, inbox, root };
	};
	const live = (db: ReturnType<typeof freshDb>) => (db.prepare(`SELECT id FROM memories ORDER BY id`).all() as { id: string }[]).map((r) => r.id);

	it('writes backlog entries with memory ids, retires only drop-class rows and stamps the rest', () => {
		const { db, plan, inbox, root } = setup();
		const res = applyPlan(db, plan, { inbox });
		expect(res).toMatchObject({ entries: 2, retired: 1, stamped: 3 });
		expect(live(db)).toEqual(['keep-a', 'route-a', 'route-b', 'untouched']);
		const stamped = db.prepare(`SELECT id FROM memories WHERE routed_at IS NOT NULL ORDER BY id`).all() as { id: string }[];
		expect(stamped.map((r) => r.id)).toEqual(['keep-a', 'route-a', 'route-b']);
		const file = readdirSync(join(root, 'my-repo', 'bugs'))[0];
		const text = readFileSync(join(root, 'my-repo', 'bugs', file), 'utf8');
		expect(text).toContain('source: backlog');
		expect(text).toContain('memory_ids: ["route-a"]');
		expect(selectBacklog(db).map((r) => r.id)).toEqual(['untouched']);
		db.close();
	});

	it('refuses to apply when a planned row changed since the plan, and writes nothing', () => {
		const { db, plan, inbox, root } = setup();
		db.prepare(`UPDATE memories SET content_hash = 'edited' WHERE id = 'route-a'`).run();
		expect(() => applyPlan(db, plan, { inbox })).toThrow(/changed or were retired/);
		expect(existsSync(root)).toBe(false);
		expect(live(db)).toHaveLength(5);
		db.close();
	});

	it('is safe to run twice: entries keep their content-addressed names and the second pass finds the rows already stamped or gone', () => {
		const { db, plan, inbox, root } = setup();
		applyPlan(db, plan, { inbox });
		mkdirSync(root, { recursive: true });
		expect(() => applyPlan(db, plan, { inbox })).toThrow(/changed or were retired/);
		expect(readdirSync(join(root, 'my-repo', 'bugs'))).toHaveLength(1);
		db.close();
	});
});
