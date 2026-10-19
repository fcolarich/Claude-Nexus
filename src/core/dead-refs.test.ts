import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDatabase, initializeSchema } from './database.js';
import { insertMemory } from './memories.js';
import { existsSync } from 'node:fs';
import { pathRefs, retireDeadRefs, DEAD_REFS_FACTOR } from './dead-refs.js';

describe('pathRefs', () => {
	it('keeps repo-relative file paths only', () => {
		const ids = ['src/core/a.ts', 'ReflectDeps', 'claude/settings.json', 'code.claude.com/docs/llms.txt', 'Fran/x/y.ts', 'docs/README', '<domain>/<slug>.md'];
		const body = 'Edit C:/Fran/x/y.ts and src/core/a.ts; see ~/.claude/settings.json, code.claude.com/docs/llms.txt, <domain>/<slug>.md';
		expect(pathRefs(ids, body)).toEqual({ relative: ['src/core/a.ts'], absolute: ['C:/Fran/x/y.ts'] });
	});

	it('reads Windows backslash absolute paths from the body', () => {
		expect(pathRefs([], 'Lives at C:\\Fran\\repo\\b.ts now.').absolute).toEqual(['C:\\Fran\\repo\\b.ts']);
	});
});

describe('retireDeadRefs', () => {
	const setup = () => {
		const root = mkdtempSync(join(tmpdir(), 'deadrefs-'));
		mkdirSync(join(root, 'src'));
		writeFileSync(join(root, 'src', 'live.ts'), '');
		const db = openDatabase(':memory:');
		initializeSchema(db);
		const add = (body: string) => insertMemory(db, {
			title: body.slice(0, 20), body, memory_type: 'convention', scope: 'project', project: 'proj', confidence: 0.8,
			decay_class: 'stable', review_status: 'approved', source_session_id: null, discovered_from: null, tags: [], promotion_target: 'none',
		}).id;
		const conf = (id: string) => (db.prepare(`SELECT confidence c FROM memories WHERE id = ?`).get(id) as { c: number }).c;
		return { db, root, add, conf };
	};

	it('demotes once when every referenced file is gone, keeps memories with a live ref', () => {
		const { db, root, add, conf } = setup();
		const dead = add('Logic moved out of src/gone.ts entirely.');
		const mixed = add('See src/live.ts and src/gone.ts.');
		const none = add('Prefer tabs.');
		expect(retireDeadRefs(db, (_p, ref) => existsSync(join(root, ref)))).toBe(1);
		expect(conf(dead)).toBeCloseTo(0.8 * DEAD_REFS_FACTOR);
		expect(conf(mixed)).toBe(0.8);
		expect(conf(none)).toBe(0.8);
		expect(retireDeadRefs(db, (_p, ref) => existsSync(join(root, ref)))).toBe(0);
		db.close();
	});

	it('skips projects whose root cannot be resolved', () => {
		const { db, add, conf } = setup();
		const m = add('Logic moved out of src/gone.ts entirely.');
		expect(retireDeadRefs(db, () => null)).toBe(0);
		expect(conf(m)).toBe(0.8);
		db.close();
	});
});

describe('makeRefExists', () => {
	it('matches tracked files by path suffix and untracked files on disk; null without a repo', async () => {
		const { execFileSync } = await import('node:child_process');
		const { makeRefExists } = await import('./dead-refs.js');
		const root = mkdtempSync(join(tmpdir(), 'deadrefs-git-'));
		mkdirSync(join(root, 'sub', 'src'), { recursive: true });
		writeFileSync(join(root, 'sub', 'src', 'a.ts'), '');
		writeFileSync(join(root, 'generated.json'), '');
		execFileSync('git', ['init', '-q', root]);
		execFileSync('git', ['-C', root, 'add', 'sub/src/a.ts']);
		const db = openDatabase(':memory:');
		initializeSchema(db);
		db.prepare(`INSERT INTO sessions (session_id, project, cwd, last_active, jsonl_path) VALUES ('s', 'proj', ?, datetime('now'), 'x.jsonl')`).run(root);
		const exists = makeRefExists(db);
		expect(exists('proj', 'src/a.ts')).toBe(true);
		expect(exists('proj', 'src\\a.ts')).toBe(true);
		expect(exists('proj', 'generated.json')).toBe(true);
		expect(exists('proj', 'src/gone.ts')).toBe(false);
		expect(exists('other', 'src/a.ts')).toBeNull();
		db.close();
	});

	it('pathRefs ignores spans with spaces and build output', () => {
		const body = 'Run `node dist/capture/x.js` then check `dist/capture/x.js`.';
		expect(pathRefs(['node dist/capture/x.js', 'dist/capture/x.js'], body).relative).toEqual([]);
	});
});
