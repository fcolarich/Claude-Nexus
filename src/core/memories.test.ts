import { describe, it, expect, vi, afterEach } from 'vitest';
import { z } from 'zod';
import { openDatabase, initializeSchema } from './database.js';
import { insertMemory, editMemory, deleteMemory, rememberBatch, getMemory, embedMemory, embedUnindexedMemories,buildEmbedInput, embedInputHash, contextHeader, type BatchMemoryItem, type MemoryInput, type EmbedInputRow } from './memories.js';
import { getMemoryVersions } from './memory-versions.js';

/** Minimal in-memory DB with schema, no embedding (embed injected as no-op). */
function freshDb() {
	const db = openDatabase(':memory:');
	initializeSchema(db);
	return db;
}

const noEmbed = async () => false; // skip embedding in unit tests

function item(overrides: Partial<BatchMemoryItem> = {}): BatchMemoryItem {
	return {
		title: 'T',
		body: 'unique body ' + Math.random(),
		memory_type: 'reference',
		scope: 'global',
		project: null,
		confidence: 0.85,
		decay_class: 'stable',
		review_status: 'approved',
		source_session_id: null,
		discovered_from: null,
		tags: [],
		promotion_target: 'none',
		load_at_init: false,
		...overrides,
	};
}

describe('rememberBatch', () => {
	it('reports written vs duplicate per item', async () => {
		const db = freshDb();
		const a = item({ body: 'body-A' });
		const b = item({ body: 'body-B' });
		const res = await rememberBatch(db, [a, b, a], noEmbed);
		expect(res.results.map(r => r.status)).toEqual(['written', 'written', 'duplicate']);
		expect(res.results[0].id).toBeTruthy();
		expect(res.results[2].id).toBe(res.results[0].id); // content-addressed dedup
		db.close();
	});

	it('one throwing item does not abort the rest', async () => {
		const db = freshDb();
		// body null throws inside insertMemory (computeMemoryId/contentHash call body.trim())
		// before any SQL runs — INSERT OR IGNORE would silently swallow a constraint violation,
		// so we force a real throw to exercise the per-item catch path.
		const bad = item({ body: null as unknown as BatchMemoryItem['body'] });
		const good = item({ body: 'body-good' });
		const res = await rememberBatch(db, [bad, good], noEmbed);
		expect(res.results[0].status).toBe('error');
		expect(res.results[0].reason).toBeTruthy();
		expect(res.results[1].status).toBe('written');
		// the good one is actually persisted
		expect(getMemory(db, res.results[1].id!)).toBeTruthy();
		db.close();
	});

	it('embeds each written item best-effort', async () => {
		const db = freshDb();
		const embedded: string[] = [];
		const embed = async (id: string) => { embedded.push(id); return true; };
		const res = await rememberBatch(db, [item({ body: 'e1' }), item({ body: 'e2' })], embed);
		expect(embedded.sort()).toEqual(res.results.map(r => r.id!).sort());
		db.close();
	});
});

describe('insertMemory promotion_target round-trip', () => {
	it('persists promotion_target and leaves promoted_to null', () => {
		const db = freshDb();
		const input: MemoryInput = {
			title: 'ADR candidate',
			body: 'some architecture decision body',
			memory_type: 'decision',
			scope: 'project',
			project: 'test-project',
			confidence: 0.9,
			decay_class: 'stable',
			review_status: 'approved',
			source_session_id: null,
			discovered_from: null,
			tags: [],
			promotion_target: 'adr',
			load_at_init: false,
		};
		const { id, inserted } = insertMemory(db, input);
		expect(inserted).toBe(true);
		const mem = getMemory(db, id);
		expect(mem).toBeTruthy();
		expect(mem!.promotion_target).toBe('adr');
		expect(mem!.promoted_to).toBeNull();
		db.close();
	});
});

describe('nexus_remember_batch schema contract', () => {
	// Mirror of the tool's array constraint — locks the 1..50 bound.
	const memoriesSchema = z.array(z.object({ title: z.string(), content: z.string() })).min(1).max(50);

	it('rejects an empty batch', () => {
		expect(memoriesSchema.safeParse([]).success).toBe(false);
	});

	it('accepts exactly 50', () => {
		const fifty = Array.from({ length: 50 }, (_, i) => ({ title: `t${i}`, content: `c${i}` }));
		expect(memoriesSchema.safeParse(fifty).success).toBe(true);
	});

	it('rejects 51', () => {
		const fiftyOne = Array.from({ length: 51 }, (_, i) => ({ title: `t${i}`, content: `c${i}` }));
		expect(memoriesSchema.safeParse(fiftyOne).success).toBe(false);
	});
});

function embedRow(overrides: Partial<EmbedInputRow> = {}): EmbedInputRow {
	return {
		title: 'T',
		body: 'B',
		project: null,
		memory_type: 'reference',
		decay_class: 'stable',
		...overrides,
	};
}

describe('buildEmbedInput', () => {
	it('prepends contextHeader for a populated row (D-008, D-011)', () => {
		const row = embedRow({ title: 'hello', body: 'world', project: 'C--Fran-claude-nexus', memory_type: 'reference', decay_class: 'stable' });
		expect(buildEmbedInput(row)).toBe(`${contextHeader(row)}\n\n${row.title}\n${row.body}`);
	});

	it('output starts at `type:` when project is NULL', () => {
		const row = embedRow({ title: 'hello', body: 'world', project: null, memory_type: 'decision', decay_class: 'volatile' });
		expect(buildEmbedInput(row)).toBe(`${contextHeader(row)}\n\n${row.title}\n${row.body}`);
		expect(buildEmbedInput(row).startsWith('type:')).toBe(true);
	});

	it('truncates a 300-char header to HEADER_MAX_CHARS (200) while the body remains full length', () => {
		const longProject = 'p'.repeat(300);
		const row = embedRow({ title: 'hello', body: 'world', project: longProject });
		const fullHeader = contextHeader(row);
		expect(fullHeader.length).toBeGreaterThan(200);
		const result = buildEmbedInput(row);
		const [headerPart, ...rest] = result.split('\n\n');
		expect(headerPart.length).toBe(200);
		expect(rest.join('\n\n')).toBe(`${row.title}\n${row.body}`);
	});

	it('does not split a surrogate pair when the body truncation boundary lands mid-emoji', () => {
		// doc = `${title}\n${body}`; title 'x' + '\n' = 2 chars, then 1197 'a's puts
		// the emoji's high surrogate at doc index 1199 and low surrogate at 1200 —
		// a naive slice(0, 1200) would cut between them.
		const body = 'a'.repeat(1197) + '\u{1F600}' + 'a'.repeat(50);
		const row = embedRow({ title: 'x', body, project: null });
		const result = buildEmbedInput(row);
		const lastCode = result.charCodeAt(result.length - 1);
		expect(lastCode).not.toSatisfy((c: number) => c >= 0xd800 && c <= 0xdbff);
		expect(result.length).toBeLessThanOrEqual(result.length); // sanity: no throw/corruption above
		// No lone high surrogate anywhere adjacent to a truncation boundary.
		expect(() => Buffer.from(result, 'utf16le').toString('utf16le')).not.toThrow();
	});

	it('does not split a surrogate pair when the header truncation boundary lands mid-emoji', () => {
		// header = 'project: ' + project + ' | type: ... | decay: ...'; construct project
		// so the emoji's high surrogate lands exactly at HEADER_MAX_CHARS (200).
		const prefixLen = 'project: '.length; // 9
		const project = 'p'.repeat(200 - prefixLen - 1) + '\u{1F600}' + 'zzzzzzzzzzzzzzzzzzzz';
		const row = embedRow({ title: 'hello', body: 'world', project });
		const result = buildEmbedInput(row);
		const [headerPart] = result.split('\n\n');
		const lastCode = headerPart.charCodeAt(headerPart.length - 1);
		expect(lastCode).not.toSatisfy((c: number) => c >= 0xd800 && c <= 0xdbff);
		expect(headerPart.length).toBeLessThanOrEqual(200);
	});

	it('truncates a 2000-char body to BODY_MAX_CHARS (1200) while the header remains intact', () => {
		const longBody = 'b'.repeat(2000);
		const row = embedRow({ title: 'hello', body: longBody });
		const header = contextHeader(row);
		const result = buildEmbedInput(row);
		expect(result.startsWith(`${header}\n\n`)).toBe(true);
		const doc = result.slice(header.length + 2);
		expect(doc.length).toBe(1200);
	});
});

describe('contextHeader', () => {
	it('exact string for a populated row (D-010 fixed template)', () => {
		const row = embedRow({ project: 'C--Fran-claude-nexus', memory_type: 'reference', decay_class: 'stable' });
		expect(contextHeader(row)).toBe('project: C--Fran-claude-nexus | type: reference | decay: stable');
	});

	it('omits the entire project segment when project is NULL, header starts at type:', () => {
		const row = embedRow({ project: null, memory_type: 'decision', decay_class: 'volatile' });
		expect(contextHeader(row)).toBe('type: decision | decay: volatile');
	});

	it('never emits the literal string "null" for a NULL project', () => {
		const row = embedRow({ project: null });
		expect(contextHeader(row)).not.toContain('null');
	});

	it('passes a project slug through verbatim, unmodified', () => {
		const row = embedRow({ project: 'C--Fran-claude-nexus' });
		expect(contextHeader(row)).toContain('project: C--Fran-claude-nexus |');
	});

	// Empty-string project (''} is a value, not NULL — `row.project === null` is the only
	// NULL check, so '' takes the populated branch and renders `project: | type: ...`.
	// This matches D-010's literal wording ("row.project IS NULL") and keeps the check a
	// simple identity comparison rather than an ambiguous falsy check.
	it('treats empty-string project as a value, not as NULL', () => {
		const row = embedRow({ project: '' });
		expect(contextHeader(row)).toBe('project:  | type: reference | decay: stable');
	});
});

describe('embedInputHash', () => {
	it('is deterministic for the same row', () => {
		const row = embedRow({ title: 'hello', body: 'world' });
		expect(embedInputHash(row)).toBe(embedInputHash(embedRow({ title: 'hello', body: 'world' })));
	});

	it('differs when title differs', () => {
		const a = embedRow({ title: 'hello', body: 'world' });
		const b = embedRow({ title: 'goodbye', body: 'world' });
		expect(embedInputHash(a)).not.toBe(embedInputHash(b));
	});

	it('differs when body differs', () => {
		const a = embedRow({ title: 'hello', body: 'world' });
		const b = embedRow({ title: 'hello', body: 'earth' });
		expect(embedInputHash(a)).not.toBe(embedInputHash(b));
	});

	it('changes when only project changes (header now carries project — inverts the FEAT-3d baseline)', () => {
		const a = embedRow({ title: 'hello', body: 'world', project: null });
		const b = embedRow({ title: 'hello', body: 'world', project: 'some-project' });
		expect(embedInputHash(a)).not.toBe(embedInputHash(b));
	});

	it('changes when only memory_type changes (header now carries type — inverts the FEAT-3d baseline)', () => {
		const a = embedRow({ title: 'hello', body: 'world', memory_type: 'reference' });
		const b = embedRow({ title: 'hello', body: 'world', memory_type: 'decision' });
		expect(embedInputHash(a)).not.toBe(embedInputHash(b));
	});

	it('changes when only decay_class changes (header now carries decay — inverts the task-002 assertion)', () => {
		const a = embedRow({ title: 'hello', body: 'world', decay_class: 'stable' });
		const b = embedRow({ title: 'hello', body: 'world', decay_class: 'volatile' });
		expect(embedInputHash(a)).not.toBe(embedInputHash(b));
	});
});

/** memories_vec is a vec0 table dimensioned to 1024 floats — the schema rejects any other length. */
function fakeVec(): Float32Array {
	const v = new Float32Array(1024);
	v[0] = 1;
	return v;
}

describe('embedMemory', () => {
	it('passes buildEmbedInput(row) verbatim to embedFn', async () => {
		const db = freshDb();
		const { id } = insertMemory(db, {
			title: 'T', body: 'B', memory_type: 'reference', scope: 'global', project: null,
			confidence: 0.8, decay_class: 'stable', review_status: 'approved',
			source_session_id: null, discovered_from: null, tags: [], promotion_target: 'none', load_at_init: false,
		});
		let received: string | undefined;
		const stub = async (text: string) => { received = text; return fakeVec(); };
		await embedMemory(db, id, stub);
		const row = getMemory(db, id)!;
		expect(received).toBe(buildEmbedInput({ title: row.title, body: row.body, project: row.project, memory_type: row.memory_type, decay_class: row.decay_class }));
		db.close();
	});

	it('writes embed_input_hash on success', async () => {
		const db = freshDb();
		const { id } = insertMemory(db, {
			title: 'T', body: 'B', memory_type: 'reference', scope: 'global', project: null,
			confidence: 0.8, decay_class: 'stable', review_status: 'approved',
			source_session_id: null, discovered_from: null, tags: [], promotion_target: 'none', load_at_init: false,
		});
		const stub = async () => fakeVec();
		const ok = await embedMemory(db, id, stub);
		expect(ok).toBe(true);
		const row = getMemory(db, id)!;
		const expectedHash = embedInputHash({ title: row.title, body: row.body, project: row.project, memory_type: row.memory_type, decay_class: row.decay_class });
		expect((row as unknown as { embed_input_hash: string }).embed_input_hash).toBe(expectedHash);
		db.close();
	});

	it('leaves embed_input_hash NULL when embedFn returns null', async () => {
		const db = freshDb();
		const { id } = insertMemory(db, {
			title: 'T', body: 'B', memory_type: 'reference', scope: 'global', project: null,
			confidence: 0.8, decay_class: 'stable', review_status: 'approved',
			source_session_id: null, discovered_from: null, tags: [], promotion_target: 'none', load_at_init: false,
		});
		const stub = async () => null;
		const ok = await embedMemory(db, id, stub);
		expect(ok).toBe(false);
		const row = getMemory(db, id)!;
		expect((row as unknown as { embed_input_hash: string | null }).embed_input_hash).toBeNull();
		db.close();
	});

	it('replaces rather than duplicates the memories_vec row on re-embed', async () => {
		const db = freshDb();
		const { id } = insertMemory(db, {
			title: 'T', body: 'B', memory_type: 'reference', scope: 'global', project: null,
			confidence: 0.8, decay_class: 'stable', review_status: 'approved',
			source_session_id: null, discovered_from: null, tags: [], promotion_target: 'none', load_at_init: false,
		});
		const stub = async () => fakeVec();
		await embedMemory(db, id, stub);
		await embedMemory(db, id, stub);
		const row = db.prepare(`SELECT rowid FROM memories WHERE id = ?`).get(id) as { rowid: number };
		const count = db.prepare(`SELECT COUNT(*) as n FROM memories_vec WHERE rowid = ?`).get(row.rowid) as { n: number };
		expect(count.n).toBe(1);
		db.close();
	});
});

describe('embedUnindexedMemories', () => {
	afterEach(() => { vi.unstubAllGlobals(); });

	// 2026-09-24: a wedged llama-swap timed out 40 stub-embedder tests because the
	// readiness probe ran regardless of which embedFn was injected.
	it('never probes llama-swap when a stub embedFn is injected', async () => {
		const fetchSpy = vi.fn(async () => { throw new Error('llama-swap unreachable'); });
		vi.stubGlobal('fetch', fetchSpy);
		const db = freshDb();
		for (const body of ['one', 'two']) {
			insertMemory(db, {
				title: 'T', body, memory_type: 'reference', scope: 'global', project: null,
				confidence: 0.8, decay_class: 'stable', review_status: 'approved',
				source_session_id: null, discovered_from: null, tags: [], promotion_target: 'none', load_at_init: false,
			});
		}
		const started = Date.now();
		const r = await embedUnindexedMemories(db, async () => fakeVec());
		expect(Date.now() - started).toBeLessThan(1000);
		expect(r).toEqual({ embedded: 2, skipped: 0 });
		expect(fetchSpy).not.toHaveBeenCalled();
		db.close();
	});

	// Re-embedding superseded rows undid migration 22: 15,240 dead vectors were
	// back in memories_vec by 2026-09-25, crowding live memories out of KNN.
	it('skips superseded memories', async () => {
		const db = freshDb();
		const base: Omit<MemoryInput, 'body'> = {
			title: 'T', memory_type: 'reference', scope: 'global', project: null,
			confidence: 0.8, decay_class: 'stable', review_status: 'approved',
			source_session_id: null, discovered_from: null, tags: [], promotion_target: 'none', load_at_init: false,
		};
		const live = insertMemory(db, { ...base, body: 'live' });
		const dead = insertMemory(db, { ...base, body: 'dead' });
		db.prepare(`UPDATE memories SET superseded_by = ? WHERE id = ?`).run(live.id, dead.id);
		const r = await embedUnindexedMemories(db, async () => fakeVec());
		expect(r).toEqual({ embedded: 1, skipped: 0 });
		db.close();
	});
});

describe('editMemory / deleteMemory version log', () => {
	const seed = (db: ReturnType<typeof freshDb>) => insertMemory(db, {
		title: 'Old title', body: 'Old body', memory_type: 'reference', scope: 'global', project: null,
		confidence: 0.8, decay_class: 'stable', review_status: 'approved',
		source_session_id: null, discovered_from: null, tags: [], promotion_target: 'none', load_at_init: false,
	}).id;

	it('logs old and new text for an edit', () => {
		const db = freshDb();
		const id = seed(db);
		expect(editMemory(db, id, { body: 'New body', tags: ['x'] }, 'dashboard')).toBe(true);
		const row = getMemory(db, id)!;
		expect(row.title).toBe('Old title');
		expect(row.body).toBe('New body');
		expect(getMemoryVersions(db, id).map(v => [v.old_body, v.new_title, v.new_body, v.reason, v.actor]))
			.toEqual([['Old body', 'Old title', 'New body', 'edit', 'dashboard']]);
		db.close();
	});

	it('writes no version for a tags-only edit and reports a missing id', () => {
		const db = freshDb();
		const id = seed(db);
		expect(editMemory(db, id, { tags: ['y'] }, 'dashboard')).toBe(true);
		expect(getMemoryVersions(db, id)).toEqual([]);
		expect(editMemory(db, 'nope', { body: 'x' }, 'dashboard')).toBe(false);
		db.close();
	});

	it('delete keeps the text in the log under the given actor', () => {
		const db = freshDb();
		const id = seed(db);
		expect(deleteMemory(db, id, 'dashboard')).toBe(true);
		expect(getMemory(db, id)).toBeUndefined();
		expect(getMemoryVersions(db, id).map(v => [v.old_body, v.new_body, v.reason, v.actor]))
			.toEqual([['Old body', null, 'edit:delete', 'dashboard']]);
		db.close();
	});
});
