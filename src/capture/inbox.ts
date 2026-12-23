import { createHash, randomBytes } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { getNexusConfig } from '../core/config.js';
import { findGitRoot } from '../core/project-root.js';
import { inboxFolder } from './routing-policy.js';

export type InboxSource = 'agent' | 'capture' | 'backlog';

export interface InboxEntry {
	kind: string;
	/** Repo directory name; entries with no resolvable repo use `_unassigned`. */
	repo: string;
	repo_path: string;
	project_slug: string;
	session_id?: string;
	source: InboxSource;
	created: string;
	title: string;
	body: string;
	/** Memories whose content this entry carries; the apply script retires them when it files the entry. */
	memory_ids?: string[];
	unity_version?: string;
}

export interface WriteOpts {
	root?: string;
	spool?: string;
}

/**
 * Root of the repo a finding is about: `about` is the repo name or absolute path the extractor
 * gave, `sessionRepo` the repo the session ran in. Anything that does not resolve falls back to
 * the session's repo, so a name the model made up never moves an entry.
 */
export function findingRepo(about: string | undefined, sessionRepo: string | undefined, knownRepos: string[]): string | undefined {
	if (!about) return sessionRepo;
	if (isAbsolute(about)) {
		const path = resolve(about).toLowerCase();
		const inside = knownRepos
			.filter((r) => { const root = resolve(r).toLowerCase(); return path === root || path.startsWith(`${root}\\`) || path.startsWith(`${root}/`); })
			.sort((a, b) => b.length - a.length)[0];
		if (inside) return inside;
		const root = existsSync(about) ? findGitRoot(about) : null;
		// A submodule resolves into the parent's .git/modules, which is not a checkout.
		return root && existsSync(join(root, '.git')) ? root : sessionRepo;
	}
	const key = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
	const matches = key(about) ? knownRepos.filter((r) => key(basename(r)) === key(about)) : [];
	return matches.length === 1 ? matches[0] : sessionRepo;
}

export type WriteStatus = 'written' | 'exists' | 'spooled';

export function inboxRoot(): string {
	return getNexusConfig().capture.inbox_dir;
}

export function spoolDir(): string {
	return join(homedir(), '.claude', 'memories', '_inbox-spool');
}

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();

/** Filename is content-addressed so the same finding re-extracted lands on the same path. Best effort only. */
export function entryFileName(e: Pick<InboxEntry, 'kind' | 'repo' | 'title' | 'body'>): string {
	return `${createHash('sha1').update(`${e.kind}\n${norm(e.repo)}\n${norm(e.title)}\n${norm(e.body)}`).digest('hex').slice(0, 12)}.md`;
}

export const safeSegment = (s: string) => {
	const seg = s.replace(/[^A-Za-z0-9._-]/g, '_').replace(/\.{2,}/g, '_');
	return /^\.*$/.test(seg) ? '_unassigned' : seg;
};

/** Path of an entry relative to the inbox root, or null for a kind with no inbox. */
export function entryRelPath(e: Pick<InboxEntry, 'kind' | 'repo' | 'title' | 'body'>): string | null {
	const folder = inboxFolder(e.kind, safeSegment(e.repo));
	return folder ? join(folder, entryFileName(e)) : null;
}

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

export function renderEntry(e: InboxEntry): string {
	const fm: string[] = [
		`kind: ${e.kind}`,
		`repo: ${oneLine(e.repo)}`,
		`repo_path: ${oneLine(e.repo_path)}`,
		`project_slug: ${oneLine(e.project_slug)}`,
	];
	if (e.session_id) fm.push(`session_id: ${e.session_id}`);
	fm.push(`source: ${e.source}`, `created: ${e.created}`);
	if (e.memory_ids?.length) fm.push(`memory_ids: ${JSON.stringify(e.memory_ids)}`);
	if (e.unity_version) fm.push(`unity_version: ${oneLine(e.unity_version)}`);
	fm.push(`title: ${oneLine(e.title)}`);
	return `---\n${fm.join('\n')}\n---\n${e.body.trim()}\n`;
}

const SOURCES = new Set<string>(['agent', 'capture', 'backlog']);

export function parseInboxEntry(text: string): InboxEntry | null {
	const m = text.replace(/\r\n/g, '\n').match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
	if (!m) return null;
	const fm: Record<string, string> = {};
	for (const line of m[1].split('\n')) {
		const i = line.indexOf(':');
		if (i > 0) fm[line.slice(0, i).trim()] = line.slice(i + 1).trim();
	}
	if (!fm.kind || !fm.title || !SOURCES.has(fm.source)) return null;
	let memory_ids: string[] | undefined;
	if (fm.memory_ids) {
		try {
			const v = JSON.parse(fm.memory_ids);
			if (Array.isArray(v)) memory_ids = v.filter((x) => typeof x === 'string');
		} catch { /* malformed list: treated as absent */ }
	}
	return {
		kind: fm.kind,
		repo: fm.repo ?? '_unassigned',
		repo_path: fm.repo_path ?? '',
		project_slug: fm.project_slug ?? '',
		session_id: fm.session_id,
		source: fm.source as InboxSource,
		created: fm.created ?? '',
		title: fm.title,
		body: m[2].trim(),
		memory_ids,
		unity_version: fm.unity_version,
	};
}

/** Write via a temp file and a hard link, so an existing target is never replaced and a reader never sees a partial file. */
function writeNew(path: string, content: string): 'written' | 'exists' {
	if (existsSync(path)) return 'exists';
	mkdirSync(join(path, '..'), { recursive: true });
	const tmp = `${path}.tmp-${process.pid}-${randomBytes(3).toString('hex')}`;
	writeFileSync(tmp, content);
	try {
		try {
			linkSync(tmp, path);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === 'EEXIST') return 'exists';
			if (existsSync(path)) return 'exists';
			renameSync(tmp, path);
			return 'written';
		}
		return 'written';
	} finally {
		rmSync(tmp, { force: true });
	}
}

export function flushSpool(opts: WriteOpts = {}): number {
	const root = opts.root ?? inboxRoot();
	const spool = opts.spool ?? spoolDir();
	if (!existsSync(spool)) return 0;
	let moved = 0;
	const walk = (dir: string) => {
		for (const name of readdirSync(dir)) {
			const p = join(dir, name);
			if (statSync(p).isDirectory()) { walk(p); continue; }
			if (!name.endsWith('.md')) continue;
			const target = join(root, relative(spool, p));
			try {
				writeNew(target, readFileSync(p, 'utf8'));
				rmSync(p, { force: true });
				moved++;
			} catch { /* inbox still unreachable: leave it in the spool */ }
		}
	};
	walk(spool);
	return moved;
}

const tokens = (s: string) => new Set(norm(s).split(/[^a-z0-9_]+/).filter((w) => w.length > 2));

function jaccard(a: Set<string>, b: Set<string>): number {
	if (!a.size || !b.size) return 0;
	let n = 0;
	for (const w of a) if (b.has(w)) n++;
	return n / (a.size + b.size - n);
}

const LANES = ['_done', '_rejected', '_needs-human'];

/**
 * Path of an existing entry (pending or already decided, in any lane) of the same kind and repo that
 * says the same thing: near-identical title, or similar title and body. Re-extracting a finding with
 * different wording would otherwise land under a new content hash.
 */
export function findNearDuplicate(e: InboxEntry, root: string, rel: string): string | null {
	const folder = join(rel, '..');
	const dirs = [join(root, folder)];
	for (const lane of LANES) {
		const laneDir = join(root, lane);
		if (!existsSync(laneDir)) continue;
		for (const d of readdirSync(laneDir)) dirs.push(join(laneDir, d, folder));
	}
	const t = tokens(e.title);
	const tb = tokens(`${e.title} ${e.body}`);
	for (const dir of dirs) {
		if (!existsSync(dir)) continue;
		for (const name of readdirSync(dir)) {
			if (!name.endsWith('.md')) continue;
			const p = join(dir, name);
			let other: InboxEntry | null;
			try { other = parseInboxEntry(readFileSync(p, 'utf8')); } catch { continue; }
			if (!other) continue;
			if (jaccard(t, tokens(other.title)) >= 0.8 || (jaccard(t, tokens(other.title)) >= 0.5 && jaccard(tb, tokens(`${other.title} ${other.body}`)) >= 0.6)) return p;
		}
	}
	return null;
}

/**
 * File an entry. A failure to reach the inbox falls back to the spool; only a failure of both throws.
 * Spooled entries are flushed on the next successful write. A near-duplicate of an existing entry is not written.
 */
export function writeInboxEntry(e: InboxEntry, opts: WriteOpts = {}): { path: string; status: WriteStatus } {
	const rel = entryRelPath(e);
	if (!rel) throw new Error(`kind "${e.kind}" has no inbox`);
	const root = opts.root ?? inboxRoot();
	const content = renderEntry(e);
	try {
		const dup = findNearDuplicate(e, root, rel);
		if (dup) return { path: dup, status: 'exists' };
	} catch { /* unreadable inbox: the write below falls back to the spool */ }
	try {
		const status = writeNew(join(root, rel), content);
		flushSpool(opts);
		return { path: join(root, rel), status };
	} catch {
		const spool = opts.spool ?? spoolDir();
		const status = writeNew(join(spool, rel), content);
		return { path: join(spool, rel), status: status === 'exists' ? 'exists' : 'spooled' };
	}
}
