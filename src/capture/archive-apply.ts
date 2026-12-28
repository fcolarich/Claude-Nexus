import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type Database from 'better-sqlite3';
import { flushSpool, parseInboxEntry, type InboxEntry } from './inbox.js';
import { purgeRetired, retireMemory } from '../core/retire.js';

/**
 * The write side of the archivist. The scheduled agent only DECIDES (a decision file);
 * everything that touches a repo happens here, behind the same gates every time:
 * allowed roots, default branch, clean target files, no merge/rebase, the repo's own writer lock,
 * hash-based idempotency, commits scoped to the files the writer is expected to change,
 * never a push.
 */

export type Verdict = 'file' | 'reject' | 'needs-human' | 'skip';
/** `as_kind` re-files an entry that has no repo as a generalized Unity KB entry, whatever kind it was written as. */
export interface EntryDecision { entry: string; verdict: Verdict; reason?: string; payload?: Record<string, unknown>; as_kind?: 'unity-knowledge'; target_repo?: string }
export interface UpdateBugDecision { action: 'update-bug'; repo_path: string; bug_id: string; status: string; reason?: string }
export type Decision = EntryDecision | UpdateBugDecision;

export interface FileCtx { repo: string; entry: InboxEntry; hash: string; payload: Record<string, unknown> }

export interface Writers {
	/** A reason string when the writer for this kind cannot run (e.g. env not set), else null. */
	unavailable(kind: string): string | null;
	/** Perform the write and the destination's index rebuild. Returns a reference for the log. */
	file(kind: string, ctx: FileCtx): Promise<string>;
	updateBug(repo: string, id: string, status: string): Promise<string>;
}

export interface ApplyOptions {
	inboxRoot: string;
	decisions: Decision[];
	/** Repo roots the archivist may write to (capture.archivist_repos). */
	allowedRepos: string[];
	/** Allowed repos where files are written but never committed (capture.archivist_write_only_repos). */
	writeOnlyRepos?: string[];
	/** Root of the Unity KB repo; unity-knowledge entries go here. */
	kbRepo?: string;
	proposeOnly: boolean;
	writers: Writers;
	db?: Database.Database;
	now?: Date;
	spool?: string;
	/** Seconds to wait for a repo's own writer lock before its entries are deferred. */
	writerLockWaitS?: number;
}

export interface ApplyReport {
	filed: string[];
	rejected: string[];
	needsHuman: string[];
	skipped: string[];
	proposed: string[];
	deferred: string[];
	bugUpdates: string[];
	retired: string[];
	pruned: number;
	log: string[];
}

export class ArchivistBusy extends Error {}

const LANES = ['_done', '_rejected', '_needs-human', '_filing', '_proposed', '_logs', '_decisions'];
const BUG_STATUSES = new Set(['open', 'in-progress', 'fixed', 'wontfix']);
const LOCK_STALE_MS = 3 * 3600_000;
const RETENTION_DAYS = 30;
// The archivist's shell call ends after 10 minutes, and a killed run would leave the lock behind.
const WRITER_LOCK_WAIT_S = 240;

/** Paths a writer for each kind is expected to change, relative to the destination repo. */
export const EXPECTED_PATHS: Record<string, string[]> = {
	bug: ['_documents/bugs', '_documents/bugs.md', '_documents/records.db'],
	feature: ['_documents/features', '_documents/features.md', '_documents/records.db'],
	// features paths: an ADR/DDR payload may carry a follow_on feature.
	architecture: ['_documents/decisions', '_documents/architecture.md', '_documents/design.md', '_documents/features', '_documents/features.md', '_documents/records.db'],
	design: ['_documents/decisions', '_documents/architecture.md', '_documents/design.md', '_documents/features', '_documents/features.md', '_documents/records.db'],
	'project-rule': ['_documents/project-rules.md', 'CLAUDE.md'],
	'unity-knowledge': ['Knowledge', 'Recipes', 'Sources', 'knowledge.db'],
};

const dateStr = (d: Date) => d.toISOString().slice(0, 10);

// ───────────────────────────── validation ─────────────────────────────

const str = (v: unknown) => typeof v === 'string' && v.trim().length > 0;

const REQUIRED: Record<string, string[]> = {
	bug: ['title', 'summary'],
	feature: ['title', 'summary'],
	architecture: ['title', 'decision', 'reason'],
	design: ['title', 'decision', 'reason'],
	'project-rule': ['rule'],
};
const RECIPE_FIELDS = ['problem', 'domain', 'unity_version', 'approach', 'code', 'adapting'];
const BP_FIELDS = ['title', 'domain', 'practice', 'why', 'unity_version'];

/** What is wrong with a payload for this kind, or null when it is complete. */
export function payloadProblem(kind: string, payload: Record<string, unknown> | undefined): string | null {
	if (!payload || typeof payload !== 'object') return 'payload missing';
	const need = kind === 'unity-knowledge' ? (payload.type === 'recipe' ? RECIPE_FIELDS : payload.type === 'bp' ? BP_FIELDS : null) : REQUIRED[kind];
	if (!need) return kind === 'unity-knowledge' ? 'unity-knowledge payload.type must be "recipe" or "bp"' : `no writer for kind "${kind}"`;
	const missing = need.filter((f) => !str(payload[f]));
	if (missing.length) return `payload missing: ${missing.join(', ')}`;
	if (kind === 'unity-knowledge' && payload.also_seen_in_candidate !== undefined && !/^(BP|RCP|SNP)-\S+$/.test(String(payload.also_seen_in_candidate))) return 'also_seen_in_candidate must be an existing BP-/RCP-/SNP- id';
	if (kind === 'project-rule' && (String(payload.rule).includes('\n') || String(payload.rule).length > 300)) return 'project-rule text must be one line under 300 characters';
	// The record scripts write `title: <value>` unquoted and parse it back line by line: a newline or a leading '[' corrupts the record.
	const badTitle = (t: unknown) => typeof t === 'string' && (t.includes('\n') || t.trim().startsWith('['));
	if (badTitle(payload.title)) return 'title must be one line and must not start with "["';
	if (payload.links !== undefined && !(kind === 'bug' || kind === 'feature')) return 'links is only for bug and feature payloads';
	if (payload.links !== undefined && !(Array.isArray(payload.links) && payload.links.every(str))) return 'links must be an array of non-empty strings';
	if (payload.supersedes !== undefined && payload.supersedes !== null) {
		const prefix = kind === 'architecture' ? 'ADR' : kind === 'design' ? 'DDR' : null;
		if (!prefix) return 'supersedes is only for architecture and design payloads';
		if (!new RegExp(`^${prefix}-[0-9A-Za-z-]+$`).test(String(payload.supersedes))) return `supersedes must be an existing ${prefix}- id`;
	}
	if (payload.follow_on !== undefined) {
		if (kind !== 'architecture' && kind !== 'design') return 'follow_on is only for architecture and design payloads';
		const f = payload.follow_on as Record<string, unknown> | null;
		if (!f || typeof f !== 'object' || !str(f.title) || !str(f.summary)) return 'follow_on needs title and summary';
		if (badTitle(f.title)) return 'follow_on title must be one line and must not start with "["';
	}
	return null;
}

const ENTRY_KEYS = ['entry', 'verdict', 'reason', 'payload', 'as_kind', 'target_repo'];
const UPDATE_BUG_KEYS = ['action', 'repo_path', 'bug_id', 'status', 'reason'];

/** A malformed decision is reported and skipped; the rest of the file still applies. Only a file that is not a list throws. */
export function parseDecisions(raw: unknown): { decisions: Decision[]; errors: string[] } {
	const list = Array.isArray(raw) ? raw : (raw as { decisions?: unknown })?.decisions;
	if (!Array.isArray(list)) throw new Error('decision file must be an array or { decisions: [...] }');
	const decisions: Decision[] = [];
	const errors: string[] = [];
	list.forEach((d, i) => {
		const o = (d ?? {}) as Record<string, unknown>;
		const label = str(o.entry) ? String(o.entry) : str(o.bug_id) ? String(o.bug_id) : '';
		const bad = (msg: string) => errors.push(`decision ${i}${label ? ` (${label})` : ''}: ${msg}`);
		// Dropping an unknown field silently changes what gets written: a misplaced also_seen_in_candidate filed duplicate KB entries.
		const known = o.action === 'update-bug' ? UPDATE_BUG_KEYS : ENTRY_KEYS;
		const unknown = Object.keys(o).filter((k) => !known.includes(k));
		if (unknown.length) return bad(`unknown field(s): ${unknown.join(', ')} (kind-specific fields go inside payload)`);
		if (o.action === 'update-bug') {
			if (!str(o.repo_path) || !str(o.bug_id) || !BUG_STATUSES.has(String(o.status)) || !/^BUG-[0-9A-Za-z-]+$/.test(String(o.bug_id))) return bad('bad update-bug');
			decisions.push({ action: 'update-bug', repo_path: String(o.repo_path), bug_id: String(o.bug_id), status: String(o.status), reason: str(o.reason) ? String(o.reason) : undefined });
			return;
		}
		if (!str(o.entry) || !['file', 'reject', 'needs-human', 'skip'].includes(String(o.verdict))) return bad('needs entry and verdict file|reject|needs-human|skip');
		if (o.as_kind !== undefined && o.as_kind !== 'unity-knowledge') return bad('as_kind can only be unity-knowledge');
		decisions.push({ entry: String(o.entry), verdict: o.verdict as Verdict, reason: str(o.reason) ? String(o.reason) : undefined, payload: o.payload as Record<string, unknown> | undefined, as_kind: o.as_kind as 'unity-knowledge' | undefined, target_repo: str(o.target_repo) ? String(o.target_repo) : undefined });
	});
	return { decisions, errors };
}

// ───────────────────────────── git ─────────────────────────────

function git(repo: string, args: string[]): { ok: boolean; out: string } {
	const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true, maxBuffer: 256 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } });
	return { ok: r.status === 0, out: (r.stdout ?? '').toString() };
}

function porcelain(repo: string): Set<string> {
	const r = git(repo, ['status', '--porcelain=v1', '-z', '-uall', '--no-renames']);
	// A partial list would hide the archivist's own files and leave them uncommitted without an error.
	if (!r.ok) throw new Error(`git status failed in ${repo}`);
	const out = new Set<string>();
	for (const rec of r.out.split('\0')) if (rec.length > 3) out.add(rec.slice(3).replace(/\\/g, '/'));
	return out;
}

const under = (path: string, roots: string[]) => roots.some((r) => path === r || path.startsWith(r + '/'));

function defaultBranch(repo: string): string | null {
	const head = git(repo, ['symbolic-ref', '--short', '-q', 'refs/remotes/origin/HEAD']);
	if (head.ok && head.out.trim()) return head.out.trim().replace(/^origin\//, '');
	for (const b of ['main', 'master']) if (git(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${b}`]).ok) return b;
	return null;
}

/** A reason string when the repo must not be committed to right now, else null. */
export function gateProblem(repo: string): string | null {
	if (!existsSync(repo)) return 'repo path does not exist';
	if (!git(repo, ['rev-parse', '--git-dir']).ok) return 'not a git repository';
	const branch = git(repo, ['symbolic-ref', '--short', '-q', 'HEAD']);
	const want = defaultBranch(repo);
	if (!branch.ok || !want || branch.out.trim() !== want) return `not on the default branch (on ${branch.out.trim() || 'detached HEAD'}, default ${want ?? 'unknown'})`;
	for (const marker of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply']) {
		const p = git(repo, ['rev-parse', '--git-path', marker]).out.trim();
		if (p && existsSync(isAbsolute(p) ? p : join(repo, p))) return `a ${marker.replace(/_HEAD$/, '').toLowerCase()} is in progress`;
	}
	return null;
}

const isDocument = (path: string) => path === '_documents/records.db' || (path.startsWith('_documents/') && path.endsWith('.md'));

/** Commit every uncommitted document under `_documents`, whoever wrote it. Git-ignored ones never show up in status. */
function commitDocuments(repo: string, log: string[]): void {
	const docs = [...porcelain(repo)].filter(isDocument);
	if (!docs.length) return;
	// Paths go through stdin: hundreds of pending records overflow the Windows command line.
	const run = (...args: string[]) => spawnSync('git', ['-C', repo, '--literal-pathspecs', ...args, '--pathspec-from-file=-', '--pathspec-file-nul'], { input: docs.join('\0'), windowsHide: true }).status === 0;
	if (!run('add', '-A') || !run('commit', '-q', '-m', `nexus-archivist: commit ${docs.length} pending document(s)`)) throw new Error('git commit of pending documents failed');
	log.push(`committed ${docs.length} pending document(s) in ${repo}`);
}

/** Commit only what the writer changed inside the expected paths. Returns the committed paths. */
function commitChanges(repo: string, before: Set<string>, expected: string[], message: string, log: string[]): string[] {
	const after = porcelain(repo);
	const changed = [...after].filter((p) => !before.has(p));
	const inScope = changed.filter((p) => under(p, expected));
	const outside = changed.filter((p) => !under(p, expected));
	if (outside.length) log.push(`outside the expected paths, left uncommitted: ${outside.join(', ')}`);
	if (!inScope.length) return [];
	const add = git(repo, ['add', '--', ...inScope]);
	if (!add.ok) throw new Error(`git add failed for ${inScope.join(', ')}`);
	const commit = git(repo, ['commit', '-q', '-m', message, '--', ...inScope]);
	if (!commit.ok) throw new Error('git commit failed');
	return inScope;
}

/**
 * Commit what other writers (extract-knowledge, harvest) left uncommitted under the expected paths,
 * so it stops blocking the dirty-file gate. Pathspec is the roots, not the files: a KB can hold
 * thousands of pending files and a file list overflows the Windows command line.
 */
function commitPending(repo: string, expected: string[], touched: ReadonlySet<string>, log: string[]): void {
	const dirty = [...porcelain(repo)].filter((p) => under(p, expected) && !touched.has(p));
	if (!dirty.length) return;
	const roots = expected.filter((e) => existsSync(join(repo, e)));
	if (!git(repo, ['add', '-A', '--', ...roots]).ok) throw new Error(`git add failed for ${roots.join(', ')}`);
	if (!git(repo, ['commit', '-q', '-m', `nexus-archivist: commit ${dirty.length} pending file(s) under ${roots.join(', ')} left by other writers`, '--', ...roots]).ok) throw new Error('git commit failed');
	log.push(`committed ${dirty.length} pending file(s) already uncommitted under ${roots.join(', ')} in ${repo}`);
}

// ───────────────────────────── filesystem helpers ─────────────────────────────

function move(from: string, to: string): void {
	mkdirSync(dirname(to), { recursive: true });
	renameSync(from, to);
}

function* walk(dir: string): Generator<string> {
	if (!existsSync(dir)) return;
	for (const name of readdirSync(dir)) {
		const p = join(dir, name);
		if (statSync(p).isDirectory()) yield* walk(p);
		else yield p;
	}
}

function containsText(dir: string, needle: string, exts: string[]): boolean {
	for (const f of walk(dir)) if (exts.some((e) => f.endsWith(e)) && readFileSync(f, 'utf8').includes(needle)) return true;
	return false;
}

/** True when `_documents/decisions` holds a record with this id. Line-anchored: the scripts write CRLF on Windows. */
function decisionExists(repo: string, id: string): boolean {
	const re = new RegExp(`^id: ${id.replace(/[^0-9A-Za-z-]/g, '')}\\s*$`, 'm');
	for (const f of walk(join(repo, '_documents', 'decisions'))) if (f.endsWith('.md') && re.test(readFileSync(f, 'utf8'))) return true;
	return false;
}

export function alreadyFiled(kind: string, repo: string, hash: string): boolean {
	if (kind === 'project-rule') {
		return ['_documents/project-rules.md', 'CLAUDE.md'].some((f) => existsSync(join(repo, f)) && readFileSync(join(repo, f), 'utf8').includes(`inbox:${hash}`));
	}
	if (kind === 'unity-knowledge') return ['Knowledge', 'Recipes'].some((d) => containsText(join(repo, d), `inbox_hash: ${hash}`, ['.md']));
	const dir = kind === 'bug' ? 'bugs' : kind === 'feature' ? 'features' : 'decisions';
	return containsText(join(repo, '_documents', dir), `inbox:${hash}`, ['.md']);
}

const POINTER = '<!-- inbox-pointer -->';

function appendToSection(text: string, heading: string, line: string): string {
	const lines = text.replace(/\r\n/g, '\n').split('\n');
	const start = lines.findIndex((l) => l.trim() === heading);
	if (start === -1) return `${text.replace(/\n*$/, '\n')}\n${heading}\n\n${line}\n`;
	let end = lines.length;
	for (let i = start + 1; i < lines.length; i++) if (/^#{1,2}\s/.test(lines[i])) { end = i; break; }
	while (end > start + 1 && lines[end - 1].trim() === '') end--;
	lines.splice(end, 0, line);
	return lines.join('\n').replace(/\n*$/, '\n');
}

/** Direct writer for project-rule entries: project-rules.md plus a pointer line in CLAUDE.md, or a critical rule straight into CLAUDE.md. */
export function writeProjectRule(repo: string, rule: string, hash: string, critical: boolean): string {
	const line = `- ${rule.trim()} <!-- inbox:${hash} -->`;
	const claude = join(repo, 'CLAUDE.md');
	let text = existsSync(claude) ? readFileSync(claude, 'utf8') : `# ${basename(repo)}\n`;
	if (!text.includes(POINTER)) {
		text = appendToSection(text, '## Project rules', `- Project rules live in [_documents/project-rules.md](_documents/project-rules.md); read it before changing how files are handled or formatted. ${POINTER}`);
	}
	if (critical) {
		text = appendToSection(text, '## Project rules', line);
		writeFileSync(claude, text);
		return 'CLAUDE.md';
	}
	writeFileSync(claude, text);
	const rules = join(repo, '_documents', 'project-rules.md');
	mkdirSync(dirname(rules), { recursive: true });
	if (!existsSync(rules)) writeFileSync(rules, '# Project rules\n\nRules for working in this project. Filed by the nexus archivist; read before changing how files are handled or formatted.\n\n');
	appendFileSync(rules, `${line}\n`);
	return '_documents/project-rules.md';
}

// ───────────────────────────── real writers ─────────────────────────────

function run(cmd: string, args: string[]): string {
	const r = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true });
	if (r.status !== 0) throw new Error(`${basename(args[0] ?? cmd)} failed: ${(r.stderr || r.stdout || '').toString().trim().slice(0, 300)}`);
	return (r.stdout ?? '').toString().trim();
}

/** Writers backed by the marketplace record scripts and the Unity KB scripts. */
export function defaultWriters(env: NodeJS.ProcessEnv = process.env): Writers {
	const python = env.NEXUS_PYTHON || 'python';
	const market = env.LOCAL_MARKETPLACE ? join(env.LOCAL_MARKETPLACE, 'plugins', 'flow-initialize-project', 'scripts') : null;
	const kbScripts = env.UNITY_KNOWLEDGE_ROOT ? join(dirname(resolve(env.UNITY_KNOWLEDGE_ROOT)), 'scripts') : null;
	const script = (name: string) => join(market as string, name);

	return {
		unavailable(kind) {
			if (kind === 'project-rule') return null;
			if (kind === 'unity-knowledge') return kbScripts ? null : 'UNITY_KNOWLEDGE_ROOT is not set';
			return market ? null : 'LOCAL_MARKETPLACE is not set';
		},
		async file(kind, { repo, entry, hash, payload }) {
			const tags = [...((payload.tags as string[]) ?? []), `inbox:${hash}`];
			const provenance = `\n\nFiled from ${entry.source} entry${entry.session_id ? ` (session ${entry.session_id})` : ''}.`;
			if (kind === 'project-rule') return writeProjectRule(repo, String(payload.rule), hash, payload.critical === true);
			if (kind === 'unity-knowledge') {
				const tmp = join(repo, `.archivist-${hash}.json`);
				const origin = entry.repo === '_unassigned' ? undefined : entry.repo;
				// Same pattern already in the KB (found by the archivist's search): record where it was seen again, write no new entry.
				if (payload.also_seen_in_candidate) {
					if (!origin) throw new Error('also_seen_in_candidate needs a project to record, and this entry has none');
					const out = run(python, [join(kbScripts as string, 'append_also_seen_in.py'), '--bp-id', String(payload.also_seen_in_candidate), '--project', origin]);
					if (/Failed: [1-9]/.test(out)) throw new Error(`append_also_seen_in.py failed: ${out.slice(-300)}`);
					return out.split('\n').find((l) => l.trim().startsWith('+') || l.trim().startsWith('=')) ?? 'also_seen_in recorded';
				}
				// A cited URL is kept: add_bps/add_recipes accept it and tag source/<slug> from it; "observed in" is the fallback.
					const cited = typeof payload.source === 'string' && /^https?:\/\/\S+$/.test(payload.source.trim()) ? payload.source.trim() : null;
					const item = { ...payload, source: cited ?? (origin ? `observed in ${origin}` : 'observed in a session with no project'), inbox_hash: hash, also_seen_in: origin ? [origin] : [], tags: payload.tags ?? [] };
				writeFileSync(tmp, JSON.stringify([item]));
				try {
					const w = payload.type === 'recipe' ? 'add_recipes.py' : 'add_bps.py';
					const out = run(python, [join(kbScripts as string, w), '--input', tmp]);
					const failed = /Failed: (\d+)/.exec(out);
					if (failed && Number(failed[1]) > 0) throw new Error(`${w} rejected the item: ${out.slice(-300)}`);
					run(python, [join(kbScripts as string, 'rebuild_index.py')]);
					return out.split('\n').pop() ?? w;
				} finally {
					rmSync(tmp, { force: true });
				}
			}
			const writer = kind === 'bug' ? 'add_bug.py' : kind === 'feature' ? 'add_feature.py' : kind === 'architecture' ? 'add_adr.py' : 'add_ddr.py';
			const body = kind === 'bug' || kind === 'feature'
				? { title: payload.title, summary: `${payload.summary}${provenance}`, tags, links: payload.links ?? [] }
				: { title: payload.title, decision: payload.decision, alternatives: str(payload.alternatives) ? payload.alternatives : 'Not recorded.', reason: `${payload.reason}${provenance}`, tags, supersedes: payload.supersedes };
			const isDecision = kind === 'architecture' || kind === 'design';
			// A superseded record must exist: add_adr/add_ddr would otherwise write a dangling link.
			if (isDecision && payload.supersedes && !decisionExists(repo, String(payload.supersedes))) throw new Error(`supersedes ${payload.supersedes}: no such record in ${repo}`);
			const out = run(python, [script(writer), '--project-root', repo, '--payload', JSON.stringify(body)]);
			const rebuild = kind === 'bug' ? 'rebuild_bugs_index.py' : kind === 'feature' ? 'rebuild_features_index.py' : 'rebuild_index.py';
			run(python, [script(rebuild), '--project-root', repo]);
			const ref = out.split('\n').pop() ?? writer;
			const followOn = payload.follow_on as { title: string; summary: string } | undefined;
			if (!isDecision || !followOn) return ref;
			// The decision describes unbuilt work: file the feature linked to the new record, like the add-adr skill's follow-on step.
			const newId = /Added: (\S+)/.exec(out)?.[1];
			if (!newId) throw new Error(`${writer} printed no record id; follow_on feature not filed (the decision itself is written)`);
			const feature = { title: followOn.title, summary: `${followOn.summary}${provenance}`, tags, links: [newId] };
			const fout = run(python, [script('add_feature.py'), '--project-root', repo, '--payload', JSON.stringify(feature)]);
			run(python, [script('rebuild_features_index.py'), '--project-root', repo]);
			return `${ref}; follow-on ${fout.split('\n').pop() ?? 'feature'}`;
		},
		async updateBug(repo, id, status) {
			const out = run(python, [script('update_bug.py'), '--project-root', repo, '--id', id, '--status', status]);
			run(python, [script('rebuild_bugs_index.py'), '--project-root', repo]);
			return out.split('\n').pop() ?? id;
		},
	};
}

// ───────────────────────────── lock ─────────────────────────────

function pidAlive(pid: number): boolean {
	try { process.kill(pid, 0); return true; } catch { return false; }
}

export function acquireLock(root: string, now = new Date()): () => void {
	const path = join(root, '.archivist.lock');
	mkdirSync(root, { recursive: true });
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			writeFileSync(path, JSON.stringify({ pid: process.pid, started: now.toISOString() }), { flag: 'wx' });
			return () => rmSync(path, { force: true });
		} catch {
			let held: { pid?: number; started?: string } = {};
			try { held = JSON.parse(readFileSync(path, 'utf8')); } catch { /* unreadable lock counts as stale */ }
			const age = now.getTime() - Date.parse(held.started ?? '');
			if (held.pid && pidAlive(held.pid) && age < LOCK_STALE_MS) throw new ArchivistBusy(`archivist already running (pid ${held.pid})`);
			rmSync(path, { force: true });
		}
	}
	throw new ArchivistBusy('could not take the archivist lock');
}

// ───────────────────────────── apply ─────────────────────────────

const normRepo = (p: string) => resolve(p).replace(/[\\/]+$/, '').toLowerCase();

function insideAllowed(repo: string, allowed: string[]): boolean {
	return allowed.some((a) => normRepo(a) === normRepo(repo));
}

// GameFeatureAtlas: a cataloguing run needs a clean tree and an unmoved HEAD while it holds this lock.
const writerLockScript = (repo: string) => join(repo, 'scripts', 'atlas.py');
const hasWriterLock = (repo: string) => existsSync(writerLockScript(repo));

/** Fixed owner: atlas.py lets the same owner back in, so the next run takes over the lock of a killed one. */
function takeWriterLock(repo: string, waitS: number): () => void {
	const python = process.env.NEXUS_PYTHON || 'python';
	const atlas = (...args: string[]) => run(python, [writerLockScript(repo), '--atlas', repo, ...args]);
	atlas('lock', 'nexus-archivist', '--wait-lock', String(waitS));
	return () => { atlas('unlock', 'nexus-archivist'); };
}

function orchestratorBusy(kbRepo: string): boolean {
	const p = join(kbRepo, 'orchestrator.pid');
	if (!existsSync(p)) return false;
	try {
		const pid = JSON.parse(readFileSync(p, 'utf8')).pid;
		return typeof pid === 'number' && pidAlive(pid);
	} catch { return false; }
}

export async function applyDecisions(opts: ApplyOptions): Promise<ApplyReport> {
	const now = opts.now ?? new Date();
	const day = dateStr(now);
	const root = opts.inboxRoot;
	const report: ApplyReport = { filed: [], rejected: [], needsHuman: [], skipped: [], proposed: [], deferred: [], bugUpdates: [], retired: [], pruned: 0, log: [] };
	const say = (m: string) => report.log.push(m);
	const isWriteOnly = (repo: string) => insideAllowed(repo, opts.writeOnlyRepos ?? []);
	/** Why this run writes to the repo without committing, else null. */
	const noCommit = (repo: string) => (isWriteOnly(repo) ? 'write-only repo' : gateProblem(repo));
	// One commit per repo per run: filings pile up here and are committed after the last decision.
	const batches = new Map<string, { before: Set<string>; expected: Set<string>; what: string[] }>();
	const batchOf = (repo: string) => {
		let b = batches.get(repo);
		if (!b) { b = { before: porcelain(repo), expected: new Set(), what: [] }; batches.set(repo, b); }
		return b;
	};
	const adopted = new Set<string>();
	function commitBatches() {
		for (const [repo, b] of batches) {
			if (!b.what.length) continue;
			const message = b.what.length === 1 ? `nexus-archivist: ${b.what[0]}` : `nexus-archivist: ${b.what.length} entries\n\n${b.what.map((w) => `- ${w}`).join('\n')}`;
			try {
				const committed = commitChanges(repo, b.before, [...b.expected], message, report.log);
				say(`committed ${committed.length} file(s) for ${b.what.length} entr${b.what.length === 1 ? 'y' : 'ies'} in ${repo}`);
			} catch (err) {
				say(`ERROR committing in ${repo}: ${(err as Error).message}`);
			}
		}
		batches.clear();
	}
	// Decisions for a repo with its own writer lock run last, so the lock is held only for that repo's writes.
	const locked = new Map<string, { repo: string; decisions: Decision[] }>();
	let holding: string | null = null;
	function waitsForLock(repo: string, d: Decision): boolean {
		if (!hasWriterLock(repo) || holding === normRepo(repo)) return false;
		const group = locked.get(normRepo(repo)) ?? { repo, decisions: [] };
		group.decisions.push(d);
		locked.set(normRepo(repo), group);
		return true;
	}
	async function applyAll(decisions: Decision[]) {
		for (const d of decisions) {
			try {
				if ('action' in d) await applyBugUpdate(d);
				else await applyEntry(d);
			} catch (err) {
				say(`ERROR ${'action' in d ? d.bug_id : d.entry}: ${(err as Error).message}`);
			}
		}
		commitBatches();
	}
	async function applyLocked(repo: string, decisions: Decision[]) {
		let unlock: () => void;
		try {
			unlock = takeWriterLock(repo, opts.writerLockWaitS ?? WRITER_LOCK_WAIT_S);
		} catch (err) {
			for (const d of decisions) {
				const what = 'action' in d ? `update-bug ${d.bug_id}` : d.entry;
				say(`deferred ${what}: writer lock of ${repo} not available: ${(err as Error).message}`);
				report.deferred.push(what);
			}
			if (!decisions.length) say(`pending documents in ${repo} not committed: writer lock not available`);
			return;
		}
		holding = normRepo(repo);
		try {
			if (!noCommit(repo)) {
				try { commitDocuments(repo, report.log); } catch (err) { say(`ERROR committing in ${repo}: ${(err as Error).message}`); }
			}
			await applyAll(decisions);
		} finally {
			holding = null;
			try { unlock(); } catch (err) { say(`ERROR releasing the writer lock of ${repo}: ${(err as Error).message}`); }
		}
	}
	const release = acquireLock(root, now);
	try {
		const moved = flushSpool({ root, spool: opts.spool });
		if (moved) say(`flushed ${moved} spooled entr${moved === 1 ? 'y' : 'ies'} into the inbox`);
		if (!opts.proposeOnly) {
			recoverInterrupted();
			// Before any filing, so pending records are not mixed into this run's own commits.
			for (const repo of new Set([...opts.allowedRepos, ...(opts.kbRepo ? [opts.kbRepo] : [])])) {
				if (noCommit(repo)) continue;
				if (hasWriterLock(repo)) {
					if ([...porcelain(repo)].some(isDocument)) locked.set(normRepo(repo), { repo, decisions: [] });
					continue;
				}
				try { commitDocuments(repo, report.log); } catch (err) { say(`ERROR committing in ${repo}: ${(err as Error).message}`); }
			}
		}

		await applyAll(opts.decisions);
		for (const { repo, decisions } of locked.values()) await applyLocked(repo, decisions);
		if (!opts.proposeOnly) pruneLanes();
		if (opts.db && !opts.proposeOnly) {
			const purged = purgeRetired(opts.db, RETENTION_DAYS);
			if (purged) say(`purged ${purged} retired memor${purged === 1 ? 'y' : 'ies'} past ${RETENTION_DAYS} days`);
		}
	} finally {
		writeLog();
		release();
	}
	return report;

	function lane(name: string, rel: string, dated = true) { return join(root, name, ...(dated ? [day] : []), rel); }

	function park(from: string, name: string, rel: string, reason: string, dated: boolean) {
		const to = lane(name, rel, dated);
		move(from, to);
		writeFileSync(`${to}.reason.txt`, `${reason}\n`);
	}

	function resolveEntry(rel: string): string | null {
		const abs = resolve(root, rel);
		const back = relative(root, abs);
		if (back.startsWith('..') || isAbsolute(back)) return null;
		if (LANES.includes(back.split(sep)[0])) return null;
		return existsSync(abs) && statSync(abs).isFile() ? abs : null;
	}

	async function applyEntry(d: EntryDecision) {
		const abs = resolveEntry(d.entry);
		if (!abs) { say(`skipped decision for ${d.entry}: not a pending inbox entry`); return; }
		const rel = relative(root, abs).split(sep).join('/');
		const hash = basename(abs).replace(/\.md$/, '');
		const parsed = parseInboxEntry(readFileSync(abs, 'utf8'));
		if (!parsed) { park(abs, '_needs-human', rel, 'unparseable inbox entry', false); report.needsHuman.push(rel); return; }

		if (opts.proposeOnly) {
			mkdirSync(join(root, '_proposed'), { recursive: true });
			writeFileSync(join(root, '_proposed', `${hash}.json`), JSON.stringify({ entry: rel, verdict: d.verdict, reason: d.reason, payload: d.payload, at: now.toISOString() }, null, 1));
			report.proposed.push(rel);
			return;
		}
		if (d.verdict === 'reject') { park(abs, '_rejected', rel, d.reason ?? 'rejected', true); report.rejected.push(rel); return; }
		if (d.verdict === 'needs-human') { park(abs, '_needs-human', rel, d.reason ?? 'needs a human', false); report.needsHuman.push(rel); return; }
		if (d.verdict === 'skip') {
			retireAll(parsed, `already recorded${d.reason ? `: ${d.reason}` : ''}`);
			park(abs, '_done', rel, `already recorded${d.reason ? `: ${d.reason}` : ''}`, true);
			report.skipped.push(rel);
			return;
		}

		const unassigned = parsed.repo === '_unassigned';
		if (d.as_kind && !unassigned) { park(abs, '_needs-human', rel, 'as_kind is only for entries with no repo', false); report.needsHuman.push(rel); return; }
		const kind = d.as_kind ?? parsed.kind;
		const problem = payloadProblem(kind, d.payload);
		if (problem) { park(abs, '_needs-human', rel, problem, false); report.needsHuman.push(rel); return; }
		const repo = kind === 'unity-knowledge' ? opts.kbRepo : d.target_repo ?? parsed.repo_path;
		if (!repo || unassigned && kind !== 'unity-knowledge' && !d.target_repo) { park(abs, '_needs-human', rel, 'no resolvable repo', false); report.needsHuman.push(rel); return; }
		if (!insideAllowed(repo, [...opts.allowedRepos, ...(opts.kbRepo ? [opts.kbRepo] : [])])) { park(abs, '_needs-human', rel, `repo not allowed: ${repo} (add it to capture.archivist_repos)`, false); report.needsHuman.push(rel); return; }
		const unavailable = opts.writers.unavailable(kind);
		if (unavailable) { park(abs, '_needs-human', rel, `writer unavailable: ${unavailable}`, false); report.needsHuman.push(rel); return; }

		if (waitsForLock(repo, d)) return;

		const expected = EXPECTED_PATHS[kind];
		const kb = kind === 'unity-knowledge';
		// The KB is shared with extract-knowledge and harvest, which leave entries uncommitted for days.
		// Refusing to file until a human commits them stalled every KB entry, so the archivist commits them first.
		const skipCommit = noCommit(repo);
		let blocked = !existsSync(repo) ? 'repo path does not exist' : !kb ? null : orchestratorBusy(repo) ? 'the KB orchestrator is running' : isWriteOnly(repo) ? null : gateProblem(repo);
		if (!blocked && kb && !skipCommit && !adopted.has(repo)) {
			adopted.add(repo);
			const b = batches.get(repo);
			const touched = b ? new Set([...porcelain(repo)].filter((p) => !b.before.has(p))) : new Set<string>();
			try { commitPending(repo, expected, touched, report.log); } catch (err) { blocked = `could not commit the pending KB changes: ${(err as Error).message}`; }
		}
		if (blocked) { say(`deferred ${rel}: ${blocked}`); report.deferred.push(rel); return; }

		const filing = lane('_filing', rel, false);
		move(abs, filing);
		try {
			const payload = d.payload as Record<string, unknown>;
			const batch = skipCommit ? undefined : batchOf(repo);
			let ref = 'already filed';
			if (!alreadyFiled(kind, repo, hash)) ref = await opts.writers.file(kind, { repo, entry: parsed, hash, payload });
			if (batch) {
				expected.forEach((e) => batch.expected.add(e));
				batch.what.push(`file ${kind} "${String(payload.title ?? payload.rule ?? payload.problem).slice(0, 80)}"`);
			}
			say(`filed ${rel} -> ${ref}${skipCommit ? ` (written, not committed: ${skipCommit}, in ${repo})` : ` (to be committed in ${repo} at the end of the run)`}`);
			retireAll(parsed, `${kind}: ${ref}`);
			park(filing, '_done', rel, `filed: ${ref}`, true);
			report.filed.push(rel);
		} catch (err) {
			park(filing, '_needs-human', rel, `writer failed: ${(err as Error).message}`, false);
			report.needsHuman.push(rel);
			say(`ERROR writing ${rel}: ${(err as Error).message}`);
		}
	}

	function retireAll(entry: InboxEntry, to: string) {
		if (!opts.db) return;
		for (const id of entry.memory_ids ?? []) {
			const r = retireMemory(opts.db, id, to, 'routed by the archivist');
			if (r.note === 'superseded') {
				mkdirSync(join(root, '_needs-human'), { recursive: true });
				writeFileSync(join(root, '_needs-human', `superseded-${id}.txt`), `Memory ${id} was superseded before its entry was filed (${to}). Review the survivor by hand.\n`);
				say(`memory ${id} superseded before filing: logged for review`);
			} else report.retired.push(...r.retired);
		}
	}

	async function applyBugUpdate(d: UpdateBugDecision) {
		if (!insideAllowed(d.repo_path, [...opts.allowedRepos, ...(opts.kbRepo ? [opts.kbRepo] : [])])) { say(`update-bug ${d.bug_id}: repo not allowed (${d.repo_path})`); return; }
		const unavailable = opts.writers.unavailable('bug');
		if (unavailable) { say(`update-bug ${d.bug_id}: writer unavailable: ${unavailable}`); return; }
		if (opts.proposeOnly) {
			mkdirSync(join(root, '_proposed'), { recursive: true });
			writeFileSync(join(root, '_proposed', `update-${d.bug_id}-${d.status}.json`), JSON.stringify({ ...d, at: now.toISOString() }, null, 1));
			report.proposed.push(`update-bug ${d.bug_id}`);
			return;
		}
		const expected = EXPECTED_PATHS.bug;
		if (!existsSync(d.repo_path)) { say(`deferred update-bug ${d.bug_id}: repo path does not exist`); report.deferred.push(`update-bug ${d.bug_id}`); return; }
		if (waitsForLock(d.repo_path, d)) return;
		const skipCommit = noCommit(d.repo_path);
		const batch = skipCommit ? undefined : batchOf(d.repo_path);
		await opts.writers.updateBug(d.repo_path, d.bug_id, d.status);
		if (batch) { expected.forEach((e) => batch.expected.add(e)); batch.what.push(`mark ${d.bug_id} ${d.status}`); }
		report.bugUpdates.push(`${d.bug_id} -> ${d.status}`);
		say(`bug ${d.bug_id} -> ${d.status}${d.reason ? ` (${d.reason})` : ''}${skipCommit ? ` (not committed: ${skipCommit})` : ''}`);
	}

	function recoverInterrupted() {
		for (const f of walk(join(root, '_filing'))) {
			const rel = relative(join(root, '_filing'), f).split(sep).join('/');
			park(f, '_needs-human', rel, 'filing was interrupted; check the repo for a half-written record before re-filing', false);
			say(`interrupted filing moved to _needs-human: ${rel}`);
		}
	}

	function pruneLanes() {
		const cutoff = now.getTime() - RETENTION_DAYS * 86_400_000;
		for (const lane of ['_done', '_rejected']) {
			const dir = join(root, lane);
			if (!existsSync(dir)) continue;
			for (const name of readdirSync(dir)) {
				if (/^\d{4}-\d{2}-\d{2}$/.test(name) && Date.parse(name) < cutoff) { rmSync(join(dir, name), { recursive: true, force: true }); report.pruned++; }
			}
		}
	}

	function writeLog() {
		const lines = [
			`## Run ${now.toISOString()}${opts.proposeOnly ? ' (propose-only)' : ''}`,
			`filed ${report.filed.length}, rejected ${report.rejected.length}, needs-human ${report.needsHuman.length}, skipped ${report.skipped.length}, proposed ${report.proposed.length}, deferred ${report.deferred.length}, bug updates ${report.bugUpdates.length}, memories retired ${report.retired.length}`,
			...report.rejected.map((r) => `- rejected: ${r} (review it in _rejected/${day})`),
			...report.log.map((l) => `- ${l}`),
			'',
		];
		mkdirSync(join(root, '_logs'), { recursive: true });
		appendFileSync(join(root, '_logs', `${day}.md`), lines.join('\n') + '\n');
	}
}

export interface PendingEntry {
	entry: string;
	kind: string;
	repo: string;
	title: string;
	body: string;
	source: string;
	created: string;
	session_id?: string;
	memory_ids?: string[];
	unity_version?: string;
}

/**
 * Entries the agent should decide on: settled for at least `minAgeMs`, not in a lane,
 * and without a proposal on file. Flushes the spool first so nothing waits there.
 */
export function listPending(root: string, now = new Date(), minAgeMs = 5 * 60_000, spool?: string, hideProposed = true): PendingEntry[] {
	flushSpool({ root, spool });
	const out: PendingEntry[] = [];
	if (!existsSync(root)) return out;
	for (const name of readdirSync(root)) {
		if (LANES.includes(name) || name.startsWith('.') || name === 'POLICY.md') continue;
		const dir = join(root, name);
		if (!statSync(dir).isDirectory()) continue;
		for (const file of walk(dir)) {
			if (!file.endsWith('.md') || now.getTime() - statSync(file).mtimeMs < minAgeMs) continue;
			const hash = basename(file).replace(/\.md$/, '');
			if (hideProposed && existsSync(join(root, '_proposed', `${hash}.json`))) continue;
			const e = parseInboxEntry(readFileSync(file, 'utf8'));
			if (!e) continue;
			out.push({ entry: relative(root, file).split(sep).join('/'), kind: e.kind, repo: e.repo, title: e.title, body: e.body, source: e.source, created: e.created, session_id: e.session_id, memory_ids: e.memory_ids, unity_version: e.unity_version });
		}
	}
	return out.sort((a, b) => a.created.localeCompare(b.created));
}
