import { describe, it, expect, beforeEach, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, initializeSchema } from '../core/database.js';
import { writeInboxEntry, type InboxEntry } from './inbox.js';
import {
	acquireLock, alreadyFiled, applyDecisions, ArchivistBusy, listPending, parseDecisions, payloadProblem, writeProjectRule,
	type Decision, type Writers,
} from './archive-apply.js';

const git = (cwd: string, ...args: string[]) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });

function makeRepo(): string {
	const repo = mkdtempSync(join(tmpdir(), 'arch-repo-'));
	git(repo, 'init', '-q', '-b', 'main');
	git(repo, 'config', 'user.email', 't@example.com');
	git(repo, 'config', 'user.name', 'T');
	git(repo, 'config', 'commit.gpgsign', 'false');
	writeFileSync(join(repo, 'README.md'), 'x\n');
	git(repo, 'add', '.');
	git(repo, 'commit', '-q', '-m', 'init');
	return repo;
}

const commits = (repo: string) => git(repo, 'log', '--format=%s').stdout.trim().split('\n').filter(Boolean);
const lastFiles = (repo: string) => git(repo, 'show', '--name-only', '--format=', 'HEAD').stdout.trim().split('\n').filter(Boolean);

let root: string;
let repo: string;
let calls: string[];

/** Stub writer: mimics the real scripts by writing the record, the db file and an index, tagged with the entry hash. */
function writers(extra?: (repo: string) => void): Writers {
	return {
		unavailable: () => null,
		async file(kind, { repo: r, hash, payload }) {
			calls.push(kind);
			const dir = join(r, '_documents', 'bugs');
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, `bug-${hash}.md`), `---\ntags: ["inbox:${hash}"]\n---\n${String(payload.summary)}\n`);
			writeFileSync(join(r, '_documents', 'records.db'), 'db');
			writeFileSync(join(r, '_documents', 'bugs.md'), '# Bugs\n');
			extra?.(r);
			return 'BUG-1';
		},
		async updateBug(r, id, status) {
			calls.push(`update:${id}:${status}`);
			mkdirSync(join(r, '_documents'), { recursive: true });
			writeFileSync(join(r, '_documents', 'bugs.md'), `# Bugs\n${id} ${status}\n`);
			return id;
		},
	};
}

function entry(over: Partial<InboxEntry> = {}): { rel: string; hash: string } {
	const e: InboxEntry = {
		kind: 'bug', repo: 'repo', repo_path: repo, project_slug: 'p', session_id: 's1', source: 'capture',
		created: '2026-11-02T00:00:00Z', title: 'Crash on load', body: 'NRE in Loader when the save is empty.', ...over,
	};
	const { path } = writeInboxEntry(e, { root, spool: join(root, '..', 'spool') });
	const rel = path.slice(root.length + 1).replace(/\\/g, '/');
	return { rel, hash: rel.split('/').pop()!.replace(/\.md$/, '') };
}

const fileBug = (rel: string, summary = 'NRE in Loader when the save is empty.'): Decision =>
	({ entry: rel, verdict: 'file', payload: { title: 'Crash on load', summary } });

const apply = (decisions: Decision[], over: Record<string, unknown> = {}) =>
	applyDecisions({ inboxRoot: root, decisions, allowedRepos: [repo], proposeOnly: false, writers: writers(), now: new Date('2026-11-03T03:30:00Z'), ...over } as never);

beforeEach(async () => {
	// The git calls are synchronous, so the file never leaves the microtask queue: past 60s vitest's reporting RPC times out and the run exits 1.
	await new Promise<void>((r) => setImmediate(r));
	root = join(mkdtempSync(join(tmpdir(), 'arch-inbox-')), 'inbox');
	mkdirSync(root, { recursive: true });
	repo = makeRepo();
	calls = [];
});

// Each test shells out to git in a fresh repo; that is slow on Windows under a parallel run.
vi.setConfig({ testTimeout: 30_000 });

describe('applyDecisions: filing', () => {
	it('files a bug, commits only the expected paths, moves the entry to _done and never pushes', async () => {
		const { rel } = entry();
		const report = await apply([fileBug(rel)], { writers: writers((r) => writeFileSync(join(r, 'stray.txt'), 'x')) });

		expect(report.filed).toEqual([rel]);
		expect(commits(repo)[0]).toBe('nexus-archivist: file bug "Crash on load"');
		expect(lastFiles(repo).sort()).toEqual(['_documents/bugs.md', `_documents/bugs/bug-${rel.split('/').pop()!.replace('.md', '')}.md`, '_documents/records.db'].sort());
		expect(git(repo, 'status', '--porcelain').stdout).toContain('stray.txt');
		expect(existsSync(join(root, rel))).toBe(false);
		expect(existsSync(join(root, '_done', '2026-11-03', rel))).toBe(true);
		expect(readFileSync(join(root, '_logs', '2026-11-03.md'), 'utf8')).toContain('outside the expected paths');
	});

	it('commits once per repo per run, however many entries were filed', async () => {
		const a = entry({ title: 'First bug' });
		const b = entry({ title: 'Second bug' });
		const before = commits(repo).length;
		const report = await apply([fileBug(a.rel), fileBug(b.rel)]);
		expect(report.filed).toEqual([a.rel, b.rel]);
		expect(report.deferred).toEqual([]);
		expect(commits(repo).length).toBe(before + 1);
		expect(git(repo, 'log', '-1', '--format=%B').stdout).toContain('2 entries');
		expect(git(repo, 'status', '--porcelain').stdout.trim()).toBe('');
	});

	it('commits its record when git status prints more than 1 MB', async () => {
		// Staged but never on disk: 6000 long paths that sort before _documents.
		const blob = git(repo, 'rev-parse', 'HEAD:README.md').stdout.trim();
		const index = Array.from({ length: 6000 }, (_, i) => `100644 ${blob}\tA/${String(i).padStart(200, '0')}\n`).join('');
		expect(spawnSync('git', ['-C', repo, 'update-index', '--index-info'], { input: index }).status).toBe(0);
		const { rel, hash } = entry();
		const report = await apply([fileBug(rel)]);
		expect(report.filed).toEqual([rel]);
		expect(lastFiles(repo)).toContain(`_documents/bugs/bug-${hash}.md`);
		expect(lastFiles(repo)).toHaveLength(3);
	});

	it('does not file the same entry twice: the hash found at the destination skips the writer and the commit', async () => {
		const { rel, hash } = entry();
		await apply([fileBug(rel)]);
		const before = commits(repo).length;
		expect(alreadyFiled('bug', repo, hash)).toBe(true);

		const again = entry();
		expect(again.hash).toBe(hash);
		await apply([fileBug(again.rel)]);
		expect(calls).toEqual(['bug']);
		expect(commits(repo).length).toBe(before);
	});

	it('retires the entry memories after filing and flags one superseded in the meantime', async () => {
		const db = openDatabase(':memory:');
		initializeSchema(db);
		const add = (id: string, by: string | null = null) => {
			db.prepare(`INSERT INTO memories (id, title, body, memory_type, review_status, content_hash) VALUES (?, ?, ?, 'insight', 'approved', ?)`).run(id, `t ${id}`, `b ${id}`, `h-${id}`);
			if (by) db.prepare(`UPDATE memories SET superseded_by = ? WHERE id = ?`).run(by, id);
		};
		add('live');
		add('new');
		add('old', 'new');
		const { rel } = entry({ memory_ids: ['live', 'old'] });
		const report = await apply([fileBug(rel)], { db });
		expect(report.retired).toEqual(['live']);
		expect(db.prepare(`SELECT id FROM memories WHERE id = 'live'`).get()).toBeUndefined();
		expect(existsSync(join(root, '_needs-human', 'superseded-old.txt'))).toBe(true);
		db.close();
	});
});

describe('applyDecisions: gates', () => {
	it('commits pending documents, and only documents, before filing', async () => {
		mkdirSync(join(repo, '_documents', 'decisions'), { recursive: true });
		writeFileSync(join(repo, '_documents', 'records.db'), 'v1');
		git(repo, 'add', '.');
		git(repo, 'commit', '-q', '-m', 'db');
		writeFileSync(join(repo, '_documents', 'records.db'), 'v2');
		writeFileSync(join(repo, '_documents', 'decisions', 'adr-1 [x].md'), 'adr');
		writeFileSync(join(repo, '_documents', 'helper.py'), 'code');
		writeFileSync(join(repo, 'README.md'), 'edited\n');
		const { rel } = entry();
		const report = await apply([fileBug(rel)]);
		expect(report.filed).toEqual([rel]);
		expect(commits(repo)[1]).toBe('nexus-archivist: commit 2 pending document(s)');
		expect(git(repo, 'status', '--porcelain', '-uall').stdout.trim().split('\n').map((l) => l.trim()).sort())
			.toEqual(['?? _documents/helper.py', 'M README.md']);
	});

	it('commits pending documents even when there is nothing to decide', async () => {
		mkdirSync(join(repo, '_documents'), { recursive: true });
		writeFileSync(join(repo, '_documents', 'notes.md'), 'n');
		await apply([]);
		expect(lastFiles(repo)).toEqual(['_documents/notes.md']);
	});

	it('writes without committing off the default branch and during a merge', async () => {
		git(repo, 'checkout', '-q', '-b', 'feature');
		const first = entry();
		expect((await apply([fileBug(first.rel)])).filed).toEqual([first.rel]);
		git(repo, 'checkout', '-q', 'main');
		writeFileSync(join(repo, '.git', 'MERGE_HEAD'), 'deadbeef\n');
		const second = entry({ title: 'Other crash', body: 'Another crash.' });
		expect((await apply([fileBug(second.rel)])).filed).toEqual([second.rel]);
		expect(commits(repo)).toEqual(['init']);
	});

	it('writes but does not commit in a write-only repo, even on a feature branch with other dirty files', async () => {
		git(repo, 'checkout', '-q', '-b', 'feature');
		writeFileSync(join(repo, 'README.md'), 'dirty\n');
		const { rel, hash } = entry();
		const before = commits(repo);
		const report = await apply([fileBug(rel)], { writeOnlyRepos: [repo] });
		expect(report.filed).toEqual([rel]);
		expect(commits(repo)).toEqual(before);
		expect(existsSync(join(repo, '_documents', 'bugs', `bug-${hash}.md`))).toBe(true);
		expect(git(repo, 'status', '--porcelain').stdout).toContain('README.md');
	});

	it('sends an entry for a repo that is not on the allowed list to _needs-human', async () => {
		const { rel } = entry();
		const report = await apply([fileBug(rel)], { allowedRepos: [] });
		expect(report.needsHuman).toEqual([rel]);
		expect(readFileSync(join(root, '_needs-human', `${rel}.reason.txt`), 'utf8')).toContain('repo not allowed');
	});

	it('sends an entry with an incomplete payload or an unavailable writer to _needs-human', async () => {
		const a = entry({ title: 'A' });
		const b = entry({ title: 'B' });
		const r1 = await apply([{ entry: a.rel, verdict: 'file', payload: { title: 'A' } }]);
		expect(r1.needsHuman).toEqual([a.rel]);
		const r2 = await apply([fileBug(b.rel)], { writers: { ...writers(), unavailable: () => 'LOCAL_MARKETPLACE is not set' } });
		expect(r2.needsHuman).toEqual([b.rel]);
	});

	it('ignores decisions that point outside the pending inbox', async () => {
		entry();
		const report = await apply([fileBug('../outside.md'), fileBug('_done/2026-11-03/x.md')]);
		expect(report.filed).toEqual([]);
		expect(report.log.filter((l) => l.startsWith('skipped decision'))).toHaveLength(2);
	});
});

describe('applyDecisions: modes and lanes', () => {
	it('propose-only records the proposal and changes nothing else', async () => {
		const { rel, hash } = entry();
		const report = await apply([fileBug(rel)], { proposeOnly: true });
		expect(report.proposed).toEqual([rel]);
		expect(existsSync(join(root, '_proposed', `${hash}.json`))).toBe(true);
		expect(existsSync(join(root, rel))).toBe(true);
		expect(commits(repo)).toEqual(['init']);
		expect(calls).toEqual([]);
	});

	it('propose-only leaves the lanes alone and a run with propose-only off recovers an interrupted filing', async () => {
		mkdirSync(join(root, '_done', '2026-09-01'), { recursive: true });
		mkdirSync(join(root, '_filing', 'repo', 'bugs'), { recursive: true });
		writeFileSync(join(root, '_filing', 'repo', 'bugs', 'half.md'), 'x');
		expect((await apply([], { proposeOnly: true })).pruned).toBe(0);
		expect(existsSync(join(root, '_done', '2026-09-01'))).toBe(true);
		expect(existsSync(join(root, '_filing', 'repo', 'bugs', 'half.md'))).toBe(true);
		await apply([]);
		expect(existsSync(join(root, '_filing', 'repo', 'bugs', 'half.md'))).toBe(false);
		expect(readFileSync(join(root, '_needs-human', 'repo', 'bugs', 'half.md.reason.txt'), 'utf8')).toContain('interrupted');
	});

	it('defers a Unity KB filing while the orchestrator pid is live', async () => {
		const kb = makeRepo();
		writeFileSync(join(kb, 'orchestrator.pid'), JSON.stringify({ pid: process.pid }));
		const { rel } = entry({ kind: 'unity-knowledge', repo_path: repo, unity_version: '6000.0' });
		const decision: Decision = { entry: rel, verdict: 'file', payload: { type: 'bp', title: 'T', domain: 'editor', practice: 'p', why: 'w', unity_version: '6000.0', tags: [] } };
		const report = await apply([decision], { kbRepo: kb, allowedRepos: [] });
		expect(report.deferred).toEqual([rel]);
		expect(calls).toEqual([]);
	});

	it('commits changes other writers left in the Unity KB, then files and commits its own entry', async () => {
		const kb = makeRepo();
		mkdirSync(join(kb, 'Knowledge', 'editor'), { recursive: true });
		writeFileSync(join(kb, 'Knowledge', 'editor', 'INDEX.md'), 'old\n');
		git(kb, 'add', '.');
		git(kb, 'commit', '-q', '-m', 'index');
		writeFileSync(join(kb, 'Knowledge', 'editor', 'INDEX.md'), 'changed by extract-knowledge\n');
		writeFileSync(join(kb, 'Knowledge', 'editor', 'theirs.md'), 'x\n');
		writeFileSync(join(kb, 'UnityDriver.md'), 'outside the KB paths\n');
		const { rel } = entry({ kind: 'unity-knowledge', repo_path: repo, unity_version: '6000.0' });
		const payload = { type: 'bp', title: 'T', domain: 'editor', practice: 'p', why: 'w', unity_version: '6000.0', tags: [] };
		const report = await apply([{ entry: rel, verdict: 'file', payload }], {
			kbRepo: kb, allowedRepos: [],
			writers: writers((r) => writeFileSync(join(r, 'Knowledge', 'editor', 'mine.md'), 'y\n')),
		});

		expect(report.deferred).toEqual([]);
		expect(report.filed).toEqual([rel]);
		const log = commits(kb);
		expect(log[0]).toBe('nexus-archivist: file unity-knowledge "T"');
		expect(log[1]).toContain('pending file(s) under Knowledge');
		expect(lastFiles(kb)).toEqual(['Knowledge/editor/mine.md']);
		expect(git(kb, 'show', '--name-only', '--format=', 'HEAD~1').stdout).toContain('Knowledge/editor/theirs.md');
		expect(git(kb, 'status', '--porcelain').stdout.trim()).toContain('UnityDriver.md');
	});

	it('still defers a Unity KB filing when the KB is on a feature branch', async () => {
		const kb = makeRepo();
		git(kb, 'checkout', '-q', '-b', 'wip');
		mkdirSync(join(kb, 'Knowledge'), { recursive: true });
		writeFileSync(join(kb, 'Knowledge', 'theirs.md'), 'x\n');
		const { rel } = entry({ kind: 'unity-knowledge', repo_path: repo, unity_version: '6000.0' });
		const report = await apply([{ entry: rel, verdict: 'file', payload: { type: 'bp', title: 'T', domain: 'editor', practice: 'p', why: 'w', unity_version: '6000.0', tags: [] } }], { kbRepo: kb, allowedRepos: [] });
		expect(report.deferred).toEqual([rel]);
		expect(commits(kb)).toEqual(['init']);
	});

	it('moves reject and skip verdicts to their lanes', async () => {
		const a = entry({ title: 'A' });
		const b = entry({ title: 'B' });
		const report = await apply([{ entry: a.rel, verdict: 'reject', reason: 'already fixed' }, { entry: b.rel, verdict: 'skip', reason: 'in ADR-3' }]);
		expect(report.rejected).toEqual([a.rel]);
		expect(report.skipped).toEqual([b.rel]);
		expect(readFileSync(join(root, '_rejected', '2026-11-03', `${a.rel}.reason.txt`), 'utf8')).toContain('already fixed');
		expect(existsSync(join(root, '_done', '2026-11-03', b.rel))).toBe(true);
	});

	it('updates a bug status behind the same gates', async () => {
		const report = await apply([{ action: 'update-bug', repo_path: repo, bug_id: 'BUG-20261101000000-aa', status: 'fixed', reason: 'fixed in abc123' }]);
		expect(report.bugUpdates).toEqual(['BUG-20261101000000-aa -> fixed']);
		expect(commits(repo)[0]).toBe('nexus-archivist: mark BUG-20261101000000-aa fixed');
	});

	it('updates a bug in the KB repo without listing it as an archivist repo', async () => {
		const kb = makeRepo();
		const report = await apply([{ action: 'update-bug', repo_path: kb, bug_id: 'BUG-20261101000000-aa', status: 'fixed' }], { kbRepo: kb, allowedRepos: [] });
		expect(report.bugUpdates).toEqual(['BUG-20261101000000-aa -> fixed']);
	});

	it('prunes dated lane folders past 30 days', async () => {
		mkdirSync(join(root, '_done', '2026-09-01'), { recursive: true });
		mkdirSync(join(root, '_done', '2026-10-25'), { recursive: true });
		const report = await apply([]);
		expect(report.pruned).toBe(1);
		expect(existsSync(join(root, '_done', '2026-09-01'))).toBe(false);
		expect(existsSync(join(root, '_done', '2026-10-25'))).toBe(true);
	});

	it('re-files an entry with no repo as Unity KB knowledge, and only with as_kind', async () => {
		const kb = makeRepo();
		const orphan = (title: string) => entry({ kind: 'project-rule', repo: '_unassigned', repo_path: '', title, body: 'Generalizable.' });
		const a = orphan('A');
		const b = orphan('B');
		const payload = { type: 'bp', title: 'T', domain: 'editor', practice: 'p', why: 'w', unity_version: '6000.0', tags: [] };
		const report = await apply([
			{ entry: a.rel, verdict: 'file', as_kind: 'unity-knowledge', payload },
			{ entry: b.rel, verdict: 'file', payload: { rule: 'x' } },
		], { kbRepo: kb, allowedRepos: [] });
		expect(report.filed).toEqual([a.rel]);
		expect(report.needsHuman).toEqual([b.rel]);
		expect(calls).toEqual(['unity-knowledge']);
	});

	it('refuses as_kind on an entry that has a repo', async () => {
		const kb = makeRepo();
		const { rel } = entry();
		const report = await apply([{ entry: rel, verdict: 'file', as_kind: 'unity-knowledge', payload: { type: 'bp', title: 'T', domain: 'editor', practice: 'p', why: 'w', unity_version: '6000.0' } }], { kbRepo: kb });
		expect(report.needsHuman).toEqual([rel]);
		expect(calls).toEqual([]);
	});
});

describe('listPending', () => {
	it('lists settled entries only, hides lanes and entries that already have a proposal', () => {
		const fresh = entry({ title: 'Fresh' });
		const settled = entry({ title: 'Settled' });
		const proposed = entry({ title: 'Proposed' });
		const old = new Date(Date.now() - 3600_000);
		for (const e of [settled, proposed]) utimesSync(join(root, e.rel), old, old);
		mkdirSync(join(root, '_proposed'), { recursive: true });
		writeFileSync(join(root, '_proposed', `${proposed.hash}.json`), '{}');
		mkdirSync(join(root, '_done', '2026-11-01'), { recursive: true });
		writeFileSync(join(root, '_done', '2026-11-01', 'x.md'), '---\nkind: bug\ntitle: t\nsource: agent\n---\nb');
		const listed = listPending(root, new Date(), 5 * 60_000, join(root, '..', 'spool'));
		expect(listed.map((e) => e.entry)).toEqual([settled.rel]);
		expect(listed.map((e) => e.entry)).not.toContain(fresh.rel);
	});
});

describe('lock', () => {
	it('refuses a second live run and takes over a stale one', () => {
		const release = acquireLock(root);
		expect(() => acquireLock(root)).toThrow(ArchivistBusy);
		release();
		writeFileSync(join(root, '.archivist.lock'), JSON.stringify({ pid: process.pid, started: '2020-01-01T00:00:00Z' }));
		const again = acquireLock(root);
		again();
		expect(readdirSync(root)).not.toContain('.archivist.lock');
	});
});

describe('project rules writer', () => {
	it('adds one pointer to CLAUDE.md, appends hashed rules, and puts a critical rule straight into CLAUDE.md', () => {
		writeFileSync(join(repo, 'CLAUDE.md'), '# Proj\n\n## Notes\n\n- keep it flat\n');
		writeProjectRule(repo, 'Use tabs in .cs files', 'aaa111', false);
		writeProjectRule(repo, 'Never edit generated indexes', 'bbb222', false);
		writeProjectRule(repo, 'Never push to main', 'ccc333', true);
		const claude = readFileSync(join(repo, 'CLAUDE.md'), 'utf8');
		expect(claude.match(/inbox-pointer/g)).toHaveLength(1);
		expect(claude).toContain('- Never push to main <!-- inbox:ccc333 -->');
		const rules = readFileSync(join(repo, '_documents', 'project-rules.md'), 'utf8');
		expect(rules).toContain('- Use tabs in .cs files <!-- inbox:aaa111 -->');
		expect(rules).toContain('- Never edit generated indexes <!-- inbox:bbb222 -->');
		expect(alreadyFiled('project-rule', repo, 'bbb222')).toBe(true);
		expect(alreadyFiled('project-rule', repo, 'zzz999')).toBe(false);
	});
});

describe('decision parsing and payload checks', () => {
	it('accepts an array or { decisions } and rejects malformed rows', () => {
		expect(parseDecisions({ decisions: [{ entry: 'a/b.md', verdict: 'reject' }] }).decisions).toHaveLength(1);
		expect(() => parseDecisions({ nope: 1 })).toThrow();
	});

	it('skips a malformed row and keeps the rest', () => {
		const r = parseDecisions([
			{ entry: 'a.md', verdict: 'reject' },
			{ entry: 'b.md', verdict: 'maybe' },
			{ action: 'update-bug', repo_path: 'x', bug_id: 'BUG-1', status: 'closed' },
			null,
			{ entry: 'c.md', verdict: 'skip' },
		]);
		expect(r.decisions.map((d) => ('entry' in d ? d.entry : ''))).toEqual(['a.md', 'c.md']);
		expect(r.errors).toHaveLength(3);
		expect(r.errors[0]).toContain('b.md');
	});

	it('rejects a field it does not know instead of dropping it', () => {
		const r = parseDecisions([
			{ entry: 'a.md', verdict: 'file', also_seen_in_candidate: 'BP-editor/x', payload: { type: 'bp' } },
			{ action: 'update-bug', repo_path: 'x', bug_id: 'BUG-1', status: 'fixed', links: ['abc'] },
			{ entry: 'b.md', verdict: 'file', reason: 'r', payload: {}, as_kind: 'unity-knowledge', target_repo: 'x' },
		]);
		expect(r.decisions.map((d) => ('entry' in d ? d.entry : ''))).toEqual(['b.md']);
		expect(r.errors[0]).toContain('also_seen_in_candidate');
		expect(r.errors[1]).toContain('links');
	});

	it('validates supersedes, links, follow_on and titles for the record scripts', () => {
		const adr = { title: 't', decision: 'd', reason: 'r' };
		expect(payloadProblem('architecture', { ...adr, supersedes: 'ADR-20261103095103-5c' })).toBeNull();
		expect(payloadProblem('architecture', { ...adr, supersedes: 'DDR-1' })).toContain('ADR-');
		expect(payloadProblem('design', { ...adr, supersedes: 'DDR-014' })).toBeNull();
		expect(payloadProblem('bug', { title: 't', summary: 's', supersedes: 'ADR-1' })).toContain('only for architecture');
		expect(payloadProblem('bug', { title: 't', summary: 's', links: ['ADR-1', 'abc123'] })).toBeNull();
		expect(payloadProblem('bug', { title: 't', summary: 's', links: 'ADR-1' })).toContain('links');
		expect(payloadProblem('architecture', { ...adr, links: [] })).toContain('only for bug and feature');
		expect(payloadProblem('architecture', { ...adr, follow_on: { title: 'f', summary: 'Needs research: x' } })).toBeNull();
		expect(payloadProblem('architecture', { ...adr, follow_on: { title: 'f' } })).toContain('follow_on needs');
		expect(payloadProblem('bug', { title: 't', summary: 's', follow_on: { title: 'f', summary: 's' } })).toContain('only for architecture');
		expect(payloadProblem('bug', { title: '[x] broken', summary: 's' })).toContain('title');
		expect(payloadProblem('feature', { title: 'a\nb', summary: 's' })).toContain('title');
		expect(payloadProblem('architecture', { ...adr, follow_on: { title: '[f]', summary: 's' } })).toContain('follow_on title');
	});

	it('names what is missing per kind', () => {
		expect(payloadProblem('bug', { title: 't' })).toBe('payload missing: summary');
		expect(payloadProblem('architecture', { title: 't', decision: 'd', alternatives: 'a', reason: 'r' })).toBeNull();
		expect(payloadProblem('design', { title: 't', decision: 'd', reason: 'r' })).toBeNull();
		expect(payloadProblem('unity-knowledge', { type: 'bp', title: 't' })).toContain('domain');
		const full = { type: 'bp', title: 't', domain: 'editor', practice: 'p', why: 'w', unity_version: '6000.0' };
		expect(payloadProblem('unity-knowledge', { ...full, also_seen_in_candidate: 'BP-editor/x' })).toBeNull();
		expect(payloadProblem('unity-knowledge', { ...full, also_seen_in_candidate: 'not an id' })).toContain('also_seen_in_candidate');
		expect(payloadProblem('project-rule', { rule: 'a\nb' })).toContain('one line');
	});
});

describe('applyDecisions: repo with its own writer lock', () => {
	/** Stub of atlas.py: exit 3 while `held` exists, else logs the call. */
	function addWriterLock() {
		mkdirSync(join(repo, 'scripts'), { recursive: true });
		writeFileSync(join(repo, 'scripts', 'atlas.py'), [
			'import os, subprocess, sys',
			'root = sys.argv[sys.argv.index("--atlas") + 1]',
			'if os.path.exists(os.path.join(root, ".git", "held")): print("atlas locked by someone", file=sys.stderr); sys.exit(3)',
			'head = subprocess.run(["git", "-C", root, "log", "-1", "--format=%s"], capture_output=True, text=True).stdout.strip()',
			'open(os.path.join(root, ".git", "calls"), "a").write(sys.argv[3] + " " + sys.argv[4] + " | " + head + "\\n")',
		].join('\n') + '\n');
		git(repo, 'add', '.');
		git(repo, 'commit', '-q', '-m', 'atlas');
	}
	const lockCalls = () => (existsSync(join(repo, '.git', 'calls')) ? readFileSync(join(repo, '.git', 'calls'), 'utf8').trim().split(/\r?\n/) : []);

	it('writes and commits between lock and unlock, once for all entries of the repo', async () => {
		addWriterLock();
		const a = entry({ title: 'First bug' });
		const b = entry({ title: 'Second bug' });
		const report = await apply([fileBug(a.rel), fileBug(b.rel), { action: 'update-bug', repo_path: repo, bug_id: 'BUG-1', status: 'fixed' }]);
		expect(report.filed).toEqual([a.rel, b.rel]);
		expect(report.bugUpdates).toEqual(['BUG-1 -> fixed']);
		expect(lockCalls()).toEqual(['lock nexus-archivist | atlas', 'unlock nexus-archivist | nexus-archivist: 3 entries']);
		expect(git(repo, 'status', '--porcelain').stdout.trim()).toBe('');
	});

	it('defers the entries and leaves the repo alone while another writer holds the lock', async () => {
		addWriterLock();
		writeFileSync(join(repo, '.git', 'held'), '');
		mkdirSync(join(repo, '_documents'), { recursive: true });
		writeFileSync(join(repo, '_documents', 'notes.md'), 'n');
		const { rel } = entry();
		const report = await apply([fileBug(rel)], { writerLockWaitS: 0 });
		expect(report.deferred).toEqual([rel]);
		expect(calls).toEqual([]);
		expect(existsSync(join(root, rel))).toBe(true);
		expect(commits(repo)[0]).toBe('atlas');
	});

	it('commits pending documents under the lock and does not take it when there is nothing to write', async () => {
		addWriterLock();
		await apply([]);
		expect(lockCalls()).toEqual([]);
		mkdirSync(join(repo, '_documents'), { recursive: true });
		writeFileSync(join(repo, '_documents', 'notes.md'), 'n');
		await apply([]);
		expect(lockCalls()).toEqual(['lock nexus-archivist | atlas', 'unlock nexus-archivist | nexus-archivist: commit 1 pending document(s)']);
	});

	it('releases the lock when a writer fails', async () => {
		addWriterLock();
		const { rel } = entry();
		const report = await apply([fileBug(rel)], { writers: writers(() => { throw new Error('boom'); }) });
		expect(report.needsHuman).toEqual([rel]);
		expect(lockCalls().at(-1)).toContain('unlock nexus-archivist');
	});
});
