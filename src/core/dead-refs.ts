/**
 * Dead file references: a project memory whose every referenced file is gone from the
 * repo is most likely about code that no longer exists. Demoted once, not superseded:
 * a failure or decision about deleted code can still be worth recalling.
 */
import Database from 'better-sqlite3';
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { resolveGitProjectRoot } from './project-root.js';

export const DEAD_REFS_FACTOR = 0.5;

const EXT = /\.[A-Za-z0-9]{1,5}$/;
const BUILD_DIRS = new Set(['dist', 'build', 'out', 'node_modules', 'bin', 'obj', 'Library', 'Temp']);
const ABSOLUTE = /[A-Za-z]:[\\/][^\s`'"()<>\[\]{},;]+\.[A-Za-z0-9]{1,5}\b/g;

function escapeRe(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function pathRefs(identifiers: string[], body: string): { relative: string[]; absolute: string[] } {
	const absolute = Array.from(new Set(body.match(ABSOLUTE) ?? []));
	const relative = identifiers.filter(t => {
		if (!/[\/\\]/.test(t) || !EXT.test(t) || /[<>*:~\s]/.test(t) || t.startsWith('/')) return false;
		// Build output is untracked by design, so git ls-files can never vouch for it.
		if (BUILD_DIRS.has(t.split(/[\/\\]/)[0])) return false;
		// A first segment with a dot is a host (example.com/x.html) or a dot-dir piece.
		if (t.split(/[\/\\]/)[0].includes('.')) return false;
		// The identifier regex truncates C:/a/b.ts and ~/.claude/x.json into a/b.ts and
		// claude/x.json; only a standalone occurrence in the body is a repo-relative path.
		return new RegExp(`(^|[\\s\`'"(\\[])${escapeRe(t)}`).test(body);
	});
	return { relative, absolute };
}

function trackedFiles(db: Database.Database, project: string): { root: string; suffixes: Set<string> } | null {
	const cwds = db.prepare(
		`SELECT cwd FROM sessions WHERE project = ? AND cwd IS NOT NULL GROUP BY cwd ORDER BY MAX(last_active) DESC LIMIT 5`
	).all(project) as { cwd: string }[];
	for (const { cwd } of cwds) {
		if (!existsSync(cwd)) continue;
		const root = resolveGitProjectRoot(cwd);
		try {
			const out = execFileSync('git', ['-C', root, 'ls-files'], {
				encoding: 'utf-8', timeout: 10000, windowsHide: true, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
			});
			const suffixes = new Set<string>();
			for (const f of out.split('\n')) {
				const parts = f.split('/');
				for (let i = 0; i < parts.length; i++) suffixes.add(parts.slice(i).join('/'));
			}
			return { root, suffixes };
		} catch { /* not a git repo; try the next cwd */ }
	}
	return null;
}

/**
 * A ref counts as alive when any tracked file ends with it: memories cite paths relative
 * to whatever subproject they were written in, not always the repo root.
 */
export function makeRefExists(db: Database.Database): (project: string, ref: string) => boolean | null {
	const cache = new Map<string, { root: string; suffixes: Set<string> } | null>();
	return (project, ref) => {
		if (!cache.has(project)) cache.set(project, trackedFiles(db, project));
		const repo = cache.get(project);
		if (!repo) return null;
		const r = ref.replace(/\\/g, '/');
		// Untracked-but-present files (generated, ignored) are alive too.
		return repo.suffixes.has(r) || existsSync(join(repo.root, r));
	};
}

export function retireDeadRefs(
	db: Database.Database,
	refExists: (project: string, ref: string) => boolean | null = makeRefExists(db)
): number {
	const rows = db.prepare(`
		SELECT id, title, body, project, confidence, identifiers FROM memories
		WHERE review_status = 'approved' AND superseded_by IS NULL AND scope = 'project' AND project IS NOT NULL
			AND NOT EXISTS (
				SELECT 1 FROM diagnostics d WHERE d.type = 'stale' AND json_valid(d.details)
					AND json_extract(d.details, '$.reason') = 'dead_refs' AND json_extract(d.details, '$.memory_id') = memories.id
			)
	`).all() as { id: string; title: string; body: string; project: string; confidence: number; identifiers: string | null }[];

	const demote = db.prepare(`UPDATE memories SET confidence = ?, updated_at = datetime('now') WHERE id = ?`);
	const diag = db.prepare(`INSERT INTO diagnostics (type, atom_id, message, details) VALUES ('stale', NULL, ?, ?)`);

	let retired = 0;
	for (const r of rows) {
		const { relative, absolute } = pathRefs(JSON.parse(r.identifiers || '[]'), r.body);
		if (relative.length + absolute.length === 0) continue;
		if (absolute.some(a => existsSync(a))) continue;
		const alive = relative.map(p => refExists(r.project, p));
		if (alive.some(a => a !== false)) continue; // a live ref, or no repo to check against
		if (relative.length === 0) continue; // absolute-only: nothing repo-scoped to judge by
		const confidence = r.confidence * DEAD_REFS_FACTOR;
		db.transaction(() => {
			demote.run(confidence, r.id);
			diag.run(`Every referenced file is gone: ${r.title}`,
				JSON.stringify({ reason: 'dead_refs', memory_id: r.id, refs: [...relative, ...absolute].slice(0, 10), old_confidence: r.confidence }));
		})();
		retired++;
	}
	return retired;
}
