import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	findingRepo, writeInboxEntry, flushSpool, parseInboxEntry, renderEntry, entryFileName, entryRelPath, type InboxEntry,
} from './inbox.js';

const entry = (over: Partial<InboxEntry> = {}): InboxEntry => ({
	kind: 'bug', repo: 'my-repo', repo_path: 'C:/Fran/my-repo', project_slug: 'C--Fran-my-repo',
	session_id: 's1', source: 'capture', created: '2026-11-03T10:00:00.000Z',
	title: 'Exclude dead units from spawn queries', body: 'Queries lack WithNone<DeadUnitState>. Evidence: respawn delayed 25 s.',
	...over,
});

describe('inbox', () => {
	let root: string;
	let spool: string;
	beforeEach(() => {
		const base = mkdtempSync(join(tmpdir(), 'nexus-inbox-'));
		root = join(base, 'inbox');
		spool = join(base, 'spool');
	});
	afterEach(() => rmSync(join(root, '..'), { recursive: true, force: true }));

	it('round-trips frontmatter and body', () => {
		const e = entry({ memory_ids: ['a1', 'b2'], unity_version: 'Unity 6', kind: 'unity-knowledge' });
		const back = parseInboxEntry(renderEntry(e));
		expect(back).toEqual(e);
		expect(parseInboxEntry('no frontmatter')).toBeNull();
		expect(parseInboxEntry(renderEntry(e).replace('source: capture', 'source: nobody'))).toBeNull();
	});

	it('writes into the kind folder with a content-addressed name and never replaces an existing file', () => {
		const r1 = writeInboxEntry(entry(), { root, spool });
		expect(r1.status).toBe('written');
		expect(r1.path).toBe(join(root, entryRelPath(entry())!));
		writeFileSync(r1.path, 'edited by the archivist');
		const r2 = writeInboxEntry(entry(), { root, spool });
		expect(r2.status).toBe('exists');
		expect(readFileSync(r1.path, 'utf8')).toBe('edited by the archivist');
		expect(readdirSync(join(root, 'my-repo', 'bugs')).filter((f) => f.includes('.tmp-'))).toEqual([]);
	});

	it('does not write a reworded finding that matches a pending or decided entry, but writes a different one', () => {
		const first = writeInboxEntry(entry(), { root, spool });
		const reworded = entry({ title: 'Exclude dead units from the spawn queries', body: 'Spawn queries lack WithNone<DeadUnitState>; respawn delayed 25 s.' });
		const r = writeInboxEntry(reworded, { root, spool });
		expect(r.status).toBe('exists');
		expect(r.path).toBe(first.path);
		// once decided it still counts
		const decided = join(root, '_rejected', '2026-11-03', 'my-repo', 'bugs');
		mkdirSync(decided, { recursive: true });
		writeFileSync(join(decided, 'aaaaaaaaaaaa.md'), renderEntry(entry({ title: 'Decided finding about pooled audio sources leaking', body: 'AudioSource pool never returns sources.' })));
		const again = writeInboxEntry(entry({ title: 'Decided finding about pooled audio sources leaking', body: 'AudioSource pool never returns sources, leak.' }), { root, spool });
		expect(again.status).toBe('exists');
		expect(writeInboxEntry(entry({ title: 'Totally unrelated shader keyword bug', body: 'Keyword stripped in build.' }), { root, spool }).status).toBe('written');
	});

	it('uses the same name for the same finding and different names for different findings', () => {
		expect(entryFileName(entry())).toBe(entryFileName(entry({ body: '  Queries lack  WithNone<DeadUnitState>. Evidence: respawn delayed 25 s. ' })));
		expect(entryFileName(entry())).not.toBe(entryFileName(entry({ title: 'Something else' })));
	});

	it('keeps path segments safe', () => {
		for (const repo of ['../../evil', '..', '.', '']) {
			const parts = entryRelPath(entry({ repo }))!.split(/[\\/]/);
			expect(parts.some((p) => p === '..' || p === '.')).toBe(false);
			expect(parts.length).toBe(3);
		}
	});

	it('falls back to the spool when the inbox is unreachable, then drains it on the next successful write', () => {
		mkdirSync(join(root, '..'), { recursive: true });
		writeFileSync(root, 'a file where the inbox directory should be');
		const spooled = writeInboxEntry(entry(), { root, spool });
		expect(spooled.status).toBe('spooled');
		expect(existsSync(spooled.path)).toBe(true);

		rmSync(root);
		const next = writeInboxEntry(entry({ title: 'A second finding', body: 'Another body.' }), { root, spool });
		expect(next.status).toBe('written');
		expect(existsSync(spooled.path)).toBe(false);
		expect(readdirSync(join(root, 'my-repo', 'bugs')).length).toBe(2);
		expect(flushSpool({ root, spool })).toBe(0);
	});
});

describe('findingRepo', () => {
	const known = ['C:\\Fran\\lands-of-old', 'C:\\Fran\\_Old-Work\\Voodoo Magic', 'C:\\Fran\\uber-db'];
	const session = 'C:\\Fran\\LLM_Workflow_Optimization';

	it('resolves a known repo by name or by a path inside it', () => {
		expect(findingRepo('lands-of-old', session, known)).toBe(known[0]);
		expect(findingRepo('Voodoo-Magic', session, known)).toBe(known[1]);
		if (process.platform === 'win32') expect(findingRepo('c:/fran/lands-of-old/Assets/X.cs', session, known)).toBe(known[0]);
	});

	it('falls back to the session repo when absent, unknown or ambiguous', () => {
		expect(findingRepo(undefined, session, known)).toBe(session);
		expect(findingRepo('flow-shared', session, known)).toBe(session);
		expect(findingRepo('***', session, known)).toBe(session);
		expect(findingRepo('uber-db', session, [...known, 'D:\\uber_db'])).toBe(session);
		expect(findingRepo('C:\\no\\such\\repo-xyz', session, known)).toBe(session);
	});
});
