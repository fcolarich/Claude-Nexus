/**
 * Project records lane (FEAT-065): the repo's own ADR/DDR/bug/feature/note files
 * under _documents/, mirrored into the `records` table so prompt recall can
 * inject the one record that matches. The md files are the source of truth;
 * _documents/records.db is not read (no bodies, and it drifts from the files).
 */

import Database from 'better-sqlite3';
import { existsSync, readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import { findMemoryInjection } from '../capture/injection-guard.js';
import { resolveGitProjectRoot, resolveProjectSlug } from './project-root.js';

export type RecordKind = 'adr' | 'ddr' | 'bug' | 'feature' | 'note';

export interface ParsedRecord {
	id: string; kind: RecordKind; title: string; status: string | null; supersedes: string | null; body: string;
}

export interface RecordCandidate { id: string; kind: RecordKind; title: string; status: string | null; body: string }

const DIRS: Record<string, RecordKind | null> = { decisions: null, bugs: 'bug', features: 'feature', notes: 'note' };
const SYNC_EVERY_MS = 60_000;
const lastSync = new Map<string, number>();

/** Parse one record file. `dirKind` is null for decisions/, where frontmatter `type` says adr or ddr. */
export function parseRecordFile(text: string, dirKind: RecordKind | null): ParsedRecord | null {
	const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
	if (!m) return null;
	const fm: Record<string, string> = {};
	for (const line of m[1].split(/\r?\n/)) {
		const kv = /^([a-z_]+):\s*(.*)$/.exec(line);
		if (kv) fm[kv[1]] = kv[2].trim().replace(/^["']|["']$/g, '');
	}
	const kind = dirKind ?? (fm.type === 'adr' || fm.type === 'ddr' ? fm.type : null);
	if (!kind || !fm.id || !fm.title) return null;
	let body = m[2].trim();
	if (kind === 'adr' || kind === 'ddr') {
		// Decision + Reason carry the rule; Alternatives would only spend the slot's budget.
		const part = (label: string) => new RegExp(`\\*\\*${label}:\\*\\*\\s*([\\s\\S]*?)(?=\\n\\s*\\*\\*[A-Z][A-Za-z ]*:\\*\\*|$)`).exec(body)?.[1].trim();
		const decision = part('Decision');
		const reason = part('Reason');
		if (decision) body = reason ? `${decision}\n\nReason: ${reason}` : decision;
	}
	const sup = fm.supersedes && fm.supersedes !== 'null' ? fm.supersedes : null;
	return { id: fm.id, kind, title: fm.title, status: fm.status || null, supersedes: sup, body };
}

function isEligible(r: { kind: string; status: string | null }, superseded: Set<string>, id: string): boolean {
	switch (r.kind) {
		case 'adr': case 'ddr': return r.status === 'accepted' && !superseded.has(id);
		case 'bug': return r.status === 'open' || r.status === 'in-progress';
		case 'feature': return r.status === 'planned' || r.status === 'in-progress';
		case 'note': return r.status !== 'resolved';
		default: return false;
	}
}

/** Mirror <root>/_documents into `records` for one project: reparse changed files, drop deleted ones. */
export function syncProjectRecords(db: Database.Database, project: string, root: string): { changed: number; removed: number } {
	const docs = join(root, '_documents');
	const known = new Map((db.prepare(`SELECT file_path, mtime FROM records WHERE project = ?`).all(project) as { file_path: string; mtime: number }[])
		.map(r => [r.file_path, r.mtime]));
	const seen = new Set<string>();
	const upsert = db.prepare(`
		INSERT INTO records (id, project, kind, title, status, supersedes, body, file_path, mtime)
		VALUES (@id, @project, @kind, @title, @status, @supersedes, @body, @file_path, @mtime)
		ON CONFLICT(file_path) DO UPDATE SET id = excluded.id, project = excluded.project, kind = excluded.kind,
			title = excluded.title, status = excluded.status, supersedes = excluded.supersedes, body = excluded.body,
			mtime = excluded.mtime, eligible = excluded.eligible`);
	let changed = 0;
	let removed = 0;
	db.transaction(() => {
		for (const [dir, dirKind] of Object.entries(DIRS)) {
			const full = join(docs, dir);
			if (!existsSync(full)) continue;
			for (const f of readdirSync(full)) {
				if (!f.endsWith('.md')) continue;
				const file_path = join(full, f);
				seen.add(file_path);
				let mtime: number;
				try { mtime = statSync(file_path).mtimeMs; } catch { continue; }
				if (known.get(file_path) === mtime) continue;
				let parsed: ParsedRecord | null = null;
				try { parsed = parseRecordFile(readFileSync(file_path, 'utf-8'), dirKind); } catch { /* unreadable: skip */ }
				if (!parsed) continue;
				upsert.run({ ...parsed, project, file_path, mtime });
				changed++;
			}
		}
		const del = db.prepare(`DELETE FROM records WHERE file_path = ?`);
		for (const fp of known.keys()) if (!seen.has(fp)) { del.run(fp); removed++; }
		if (changed || removed) {
			const rows = db.prepare(`SELECT rowid, id, kind, status, supersedes FROM records WHERE project = ?`).all(project) as
				{ rowid: number; id: string; kind: string; status: string | null; supersedes: string | null }[];
			const superseded = new Set(rows.map(r => r.supersedes).filter((s): s is string => !!s));
			const set = db.prepare(`UPDATE records SET eligible = ? WHERE rowid = ?`);
			for (const r of rows) set.run(isEligible(r, superseded, r.id) ? 1 : 0, r.rowid);
		}
	})();
	return { changed, removed };
}

/**
 * Eligible records of the cwd's project matching an FTS5 query, best match first.
 * Syncs at most once a minute per repo. Never throws: the records lane is optional.
 */
export function findRecordCandidates(
	db: Database.Database, opts: { cwd: string; ftsQuery: string; exclude: Set<string>; limit?: number },
): RecordCandidate[] {
	try {
		const root = resolveGitProjectRoot(opts.cwd);
		const project = resolveProjectSlug(opts.cwd);
		if (!project) return [];
		const now = Date.now();
		if (now - (lastSync.get(root) ?? 0) > SYNC_EVERY_MS) {
			lastSync.set(root, now);
			syncProjectRecords(db, project, root);
		}
		const rows = db.prepare(`
			SELECT r.id, r.kind, r.title, r.status, r.body FROM records_fts f JOIN records r ON r.rowid = f.rowid
			WHERE records_fts MATCH ? AND r.project = ? AND r.eligible = 1
			ORDER BY bm25(records_fts) LIMIT ?`).all(opts.ftsQuery, project, (opts.limit ?? 10) * 2) as RecordCandidate[];
		return rows
			.filter(r => !opts.exclude.has(r.id) && findMemoryInjection({ title: r.title, body: r.body }).length === 0)
			.slice(0, opts.limit ?? 10);
	} catch {
		return [];
	}
}

/** Test hook: forget sync timestamps so the next lookup re-syncs. */
export function __resetRecordSyncForTests(): void { lastSync.clear(); }
