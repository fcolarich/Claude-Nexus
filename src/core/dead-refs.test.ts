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
