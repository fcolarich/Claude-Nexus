import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { openDatabase, initializeSchema } from './database.js';
import { refreshSessionMeta } from './session-meta.js';

function transcript(lines: object[]): string {
	const p = join(mkdtempSync(join(tmpdir(), 'nexus-meta-')), 's1.jsonl');
	writeFileSync(p, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
	return p;
}

describe('refreshSessionMeta', () => {
	it('fills a capture-created row and keeps its project', () => {
		const db = openDatabase(':memory:');
		initializeSchema(db);
		const p = transcript([
			{ type: 'user', sessionId: 's1', timestamp: '2026-12-01T10:00:00Z', gitBranch: 'main', message: { role: 'user', content: 'fix the session rows please' } },
			{ type: 'assistant', timestamp: '2026-12-01T10:05:00Z', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } },
		]);
		db.prepare(`INSERT INTO sessions (session_id, project, jsonl_path, status, summary) VALUES ('s1', 'proj', ?, 'dead', 'a pending prompt')`).run(p);

		expect(refreshSessionMeta(db, 's1', p)).toBe(true);
		const row = db.prepare(`SELECT project, started_at, last_active, message_count, summary, title, git_branch FROM sessions WHERE session_id = 's1'`).get() as Record<string, unknown>;
		expect(row).toMatchObject({
			project: 'proj', started_at: '2026-12-01T10:00:00Z', last_active: '2026-12-01T10:05:00Z',
			message_count: 2, summary: 'fix the session rows please', git_branch: 'main',
		});
		expect(row.title).toBeTruthy();
	});

	it('never moves last_active backwards and keeps a custom title', () => {
		const db = openDatabase(':memory:');
		initializeSchema(db);
		const p = transcript([{ type: 'user', timestamp: '2026-12-01T10:00:00Z', message: { role: 'user', content: 'hello there' } }]);
		db.prepare(`INSERT INTO sessions (session_id, project, jsonl_path, status, last_active, custom_title) VALUES ('s1', 'proj', ?, 'dead', '2026-12-02T00:00:00Z', 'Mine')`).run(p);
		refreshSessionMeta(db, 's1', p);
		expect(db.prepare(`SELECT last_active, title FROM sessions WHERE session_id = 's1'`).get()).toEqual({ last_active: '2026-12-02T00:00:00Z', title: 'Mine' });
	});

	it('returns false for a missing transcript', () => {
		const db = openDatabase(':memory:');
		initializeSchema(db);
		expect(refreshSessionMeta(db, 's1', join(tmpdir(), 'nope', 'x.jsonl'))).toBe(false);
	});
});
