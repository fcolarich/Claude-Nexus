import { execFileSync } from 'child_process';
import { existsSync, readdirSync, readFileSync } from 'fs';
import { dirname, join, resolve } from 'path';
import type Database from 'better-sqlite3';

/**
 * Derive the project slug from a cwd path, matching the current Claude Code
 * ~/.claude/projects/ convention: replace :, path separators, spaces, dots, and
 * underscores with '-'. ("LLM_Workflow_Optimization" → "C--Fran-LLM-Workflow-Optimization",
 * "Voodoo Magic" → "C--Fran-Voodoo-Magic", "com.x.y" → "com-x-y").
 *
 * Also collapses a literal `.worktrees`/`.claude-worktrees` path segment as a
 * defensive fallback for when git itself isn't available — resolveProjectSlug
 * below handles the general case via the actual git repo root.
 */
export function cwdToProjectSlug(cwd: string): string | null {
	const slug = cwd
		.replace(/[:\\/ ._]/g, '-')
		.replace(/-+(claude-)?worktrees?-.*$/, '')
		.replace(/^-+|-+$/g, '');
	return slug.length >= 3 ? slug : null;
}

/**
 * Resolve the canonical project root directory for a cwd via its git repository.
 * `git rev-parse --git-common-dir` always points at the *main* checkout's .git
 * directory (even from inside a worktree), so its parent is the one true project
 * root regardless of which subdirectory or worktree the caller is in. Falls back
 * to the raw cwd unchanged when git is unavailable, times out, or cwd isn't a repo
 * — callers must never block on this.
 */
export function resolveGitProjectRoot(cwd: string): string {
	return findGitRoot(cwd) ?? cwd;
}

const SIDE_NOTES = /^(.*[\\/])side-session-notes[\\/](local_[0-9a-f-]{36})(?:[\\/]|$)/i;

/**
 * Desktop-app side sessions run in <profile>/side-session-notes/local_<id>, a scratch folder
 * outside any repo. The app's own record of session local_<id>, at
 * <profile>/claude-code-sessions/<account>/<org>/local_<id>.json, holds the project folder it
 * belongs to. Null when cwd is not such a folder or the record is unreadable.
 */
export function sideSessionParentCwd(cwd: string): string | null {
	const m = SIDE_NOTES.exec(cwd);
	if (!m) return null;
	const sessions = join(m[1], 'claude-code-sessions');
	try {
		for (const account of readdirSync(sessions)) {
			for (const org of readdirSync(join(sessions, account))) {
				const file = join(sessions, account, org, `${m[2]}.json`);
				if (!existsSync(file)) continue;
				const rec = JSON.parse(readFileSync(file, 'utf-8')) as { cwd?: unknown };
				return typeof rec.cwd === 'string' && rec.cwd ? rec.cwd : null;
			}
		}
	} catch { /* unreadable app data: no project */ }
	return null;
}

const isSideNotes = (cwd: string) => SIDE_NOTES.test(cwd);

/**
 * Like resolveGitProjectRoot but null (not the raw cwd) when cwd is not in a git repo.
 * A side-session notes folder outside any repo resolves through its parent session's folder.
 */
export function findGitRoot(cwd: string): string | null {
	const own = gitRoot(cwd);
	if (own || !isSideNotes(cwd)) return own;
	const parent = sideSessionParentCwd(cwd);
	return parent ? findGitRoot(parent) : null;
}

function gitRoot(cwd: string): string | null {
	try {
		const commonDir = execFileSync('git', ['-C', cwd, 'rev-parse', '--git-common-dir'], {
			encoding: 'utf-8',
			timeout: 2000,
			windowsHide: true,
			stdio: ['ignore', 'pipe', 'ignore'],
		}).trim();
		if (!commonDir) return null;
		return dirname(resolve(cwd, commonDir));
	} catch {
		return null;
	}
}

/**
 * Compose git-root resolution with slugging â€” the one function every live-cwd call site should use.
 * A side-session notes folder outside any repo takes its parent session's project, or none.
 */
export function resolveProjectSlug(cwd: string): string | null {
	const own = gitRoot(cwd);
	if (own) return cwdToProjectSlug(own);
	if (isSideNotes(cwd)) {
		const parent = sideSessionParentCwd(cwd);
		return parent ? resolveProjectSlug(parent) : null;
	}
	return cwdToProjectSlug(cwd);
}

/**
 * Resolve a project slug from a working-directory path, with a fallback for
 * projects whose stored rows predate the git-root slugging convention:
 * 1. Git-root-resolved slug via resolveProjectSlug (collapses worktrees and
 *    subdirectories onto the repo root, e.g. "C--Fran-Monster-Hotel").
 * 2. Short-name fallback (last path segment lowercased, e.g. "monster-hotel"). Handles projects
 *    whose rows were created with a short name rather than the full path slug.
 * Each candidate is checked against atoms AND sessions/memories so every caller
 * (nexus_backfill, nexus_search, distill, ...) resolves against real data.
 */
export function resolveProjectFromCwd(db: Database.Database, cwd: string): string {
	const known = (slug: string) =>
		!!db.prepare(`SELECT 1 FROM atoms WHERE project = ? LIMIT 1`).get(slug) ||
		!!db.prepare(`SELECT 1 FROM sessions WHERE project = ? LIMIT 1`).get(slug) ||
		!!db.prepare(`SELECT 1 FROM memories WHERE project = ? LIMIT 1`).get(slug);

	const derived = resolveProjectSlug(cwd);
	if (derived && known(derived)) return derived;

	const parts = cwd.replace(/\\/g, '/').split('/').filter(Boolean);
	const shortName = parts[parts.length - 1]?.toLowerCase().replace(/_/g, '-');
	if (shortName && shortName !== derived?.toLowerCase() && known(shortName)) return shortName;

	// Fuzzy recovery: a cwd that arrived through a shell/tool which mangled path
	// separators (e.g. backslashes silently dropped by a POSIX-bash caller on
	// Windows) still slugs to the same alphanumeric skeleton as the real project
	// — "C:VoodooPaper2" and "C--Voodoo-Paper2" both collapse to "cvoodoopaper2".
	// Only trust this when exactly one known project matches, to avoid false hits.
	if (derived) {
		const skeleton = derived.toLowerCase().replace(/[^a-z0-9]/g, '');
		if (skeleton.length >= 3) {
			const rows = db.prepare(`
				SELECT DISTINCT project FROM (
					SELECT project FROM atoms WHERE project IS NOT NULL
					UNION SELECT project FROM sessions WHERE project IS NOT NULL
					UNION SELECT project FROM memories WHERE project IS NOT NULL
				)
			`).all() as { project: string }[];
			const matches = rows
				.map(r => r.project)
				.filter(p => p.toLowerCase().replace(/[^a-z0-9]/g, '') === skeleton);
			if (matches.length === 1) return matches[0];
		}
	}

	return derived ?? shortName ?? cwd;
}
