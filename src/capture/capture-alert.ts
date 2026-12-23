/**
 * Account-level capture failures (BUG-20261208035004-24). An expired Claude CLI
 * login or a used-up plan limit fails every extraction, not one session's, so
 * each held cursor waits for a next hook firing that an ended session never
 * gets. Here: classify those errors, raise a file flag the prompt hook shows
 * once per session, and drain the held sessions once an extraction succeeds.
 */
import { existsSync, readFileSync, writeFileSync, renameSync, rmSync, mkdirSync } from 'fs';
import { dirname, join } from 'path';
import { homedir } from 'os';
import type Database from 'better-sqlite3';
import { resolveProjectSlug } from '../core/project-root.js';
// Type-only: the prompt hook imports this module and must not load the capture pipeline.
import type { reflect, ReflectResult } from './reflector.js';

export type AccountErrorKind = 'auth' | 'quota';

export function accountErrorKind(message: string | null | undefined): AccountErrorKind | null {
	// An openai-compatible endpoint's 401/429 says nothing about the Claude account.
	if (!message || /\(openai-compatible\/|model endpoint HTTP/i.test(message)) return null;
	if (/failed to authenticate|not logged in|invalid api key|authentication_error|\b(?:api error|http|status(?: code)?):?\s*401\b/i.test(message)) return 'auth';
	if (/session limit|usage limit|rate limit|\b(?:api error|http|status(?: code)?):?\s*429\b/i.test(message)) return 'quota';
	return null;
}

export const DEFAULT_ALERT_PATH = join(homedir(), '.claude', 'memories', 'capture-alert.json');

interface AlertFile { kind: AccountErrorKind; since: string; message: string }

function readAlert(path: string): AlertFile | null {
	try {
		const a = JSON.parse(readFileSync(path, 'utf-8')) as Partial<AlertFile>;
		if (a.kind !== 'auth' && a.kind !== 'quota') return null;
		return { kind: a.kind, since: String(a.since ?? ''), message: String(a.message ?? '') };
	} catch { return null; }
}

// Several detached runners can raise at once; a rename keeps readers from seeing a half-written file.
function writeAtomic(path: string, text: string): void {
	try {
		mkdirSync(dirname(path), { recursive: true });
		const tmp = `${path}.${process.pid}.tmp`;
		writeFileSync(tmp, text);
		renameSync(tmp, path);
	} catch { /* best-effort */ }
}

/** Keeps `since` across repeat failures of the same kind, so sessions already told are not told again. */
export function raiseCaptureAlert(kind: AccountErrorKind, message: string, path = DEFAULT_ALERT_PATH, now = new Date()): void {
	const prev = readAlert(path);
	const since = prev?.kind === kind ? prev.since : now.toISOString();
	writeAtomic(path, JSON.stringify({ kind, since, message: message.slice(0, 300) }));
}

export function clearCaptureAlert(path = DEFAULT_ALERT_PATH): void {
	try { if (existsSync(path)) rmSync(path); } catch { /* best-effort */ }
}

/**
 * The alert for this session, at most once per alert; call markTold once the text
 * was delivered, so a failed write shows it again. Only auth: a plan limit resets
 * on its own, and the drain then catches the held sessions up.
 * The "told" mark is a per-session file holding the alert's `since`, so the
 * prompt hook never writes the shared alert file the runners write.
 */
export function pendingCaptureAlert(sessionId: string, path = DEFAULT_ALERT_PATH): { text: string; markTold: () => void } | null {
	if (!sessionId || process.env.NEXUS_NO_CAPTURE === '1') return null;
	const a = readAlert(path);
	if (!a || a.kind !== 'auth') return null;
	const mark = join(dirname(path), '.recall-state', `${sessionId}.alerted`);
	try { if (readFileSync(mark, 'utf-8') === a.since) return null; } catch { /* not told yet */ }
	const markTold = () => {
		try {
			mkdirSync(dirname(mark), { recursive: true });
			writeFileSync(mark, a.since);
		} catch { /* best-effort: worst case the alert repeats */ }
	};
	const text = `<nexus-capture-alert>\nNexus memory capture has been failing since ${a.since}: the Claude CLI login expired (${a.message.slice(0, 120)}). `
		+ `Tell the user to run \`claude /login\` in a terminal (ignore if they already did since). Held sessions are captured automatically after the next successful extraction.\n</nexus-capture-alert>`;
	return { text, markTold };
}

/**
 * Runner hook after this session's reflect(): a failed extraction with an account
 * error raises the alert; a successful one (a model call answered) clears it and
 * drains held sessions. A skipped run made no model call, so it proves nothing.
 */
export async function afterReflect(
	db: Database.Database,
	sessionId: string,
	result: ReflectResult,
	deps: { alertPath?: string; reflectFn?: typeof reflect; limit?: number } = {},
): Promise<DrainResult | null> {
	const raise = (message: string) => {
		const kind = accountErrorKind(message);
		if (kind) raiseCaptureAlert(kind, message, deps.alertPath);
	};
	if (result.extraction_failed) {
		const row = db.prepare(`SELECT last_reflect_error e FROM sessions WHERE session_id = ?`).get(sessionId) as { e: string | null } | undefined;
		raise(row?.e ?? '');
		return null;
	}
	if (result.skipped) return null;
	clearCaptureAlert(deps.alertPath);
	const drained = await drainHeldSessions(db, { excludeSessionId: sessionId, limit: deps.limit }, deps.reflectFn);
	if (drained.stoppedOn) raise(drained.stoppedOn);
	return drained;
}

export interface DrainResult {
	attempted: number;
	recovered: number;
	touchedIds: string[];
	stoppedOn?: string;
	/** Recovered sessions: they may have ended, so the caller owes them the digest and metadata pass. */
	captured: { sessionId: string; transcriptPath: string }[];
}

// A session that fails again on its own (not the account) waits this long before
// the drain pays for its held window again.
const DRAIN_BACKOFF = '-6 hours';

/**
 * Re-runs capture for sessions whose cursor is held on an account error, after an
 * extraction elsewhere proved the account works again. Never-tried sessions go
 * first, newest first; a session that failed a drain is backed off. Another
 * account error stops the drain. A held session whose transcript is gone, or
 * whose origin is excluded, can never be captured, so its error is cleared.
 */
export async function drainHeldSessions(
	db: Database.Database,
	opts: { excludeSessionId?: string; limit?: number },
	reflectFn?: typeof reflect,
): Promise<DrainResult> {
	const run = reflectFn ?? (await import('./reflector.js')).reflect;
	const rows = db.prepare(
		`SELECT session_id, project, jsonl_path, cwd, last_reflect_error FROM sessions
		 WHERE last_reflect_error IS NOT NULL AND session_id != ?
		   AND (drain_failed_at IS NULL OR drain_failed_at < datetime('now', ?))
		 ORDER BY drain_failed_at IS NOT NULL, COALESCE(last_active, '') DESC`,
	).all(opts.excludeSessionId ?? '', DRAIN_BACKOFF) as { session_id: string; project: string; jsonl_path: string; cwd: string | null; last_reflect_error: string }[];
	const errorOf = (id: string) =>
		(db.prepare(`SELECT last_reflect_error e FROM sessions WHERE session_id = ?`).get(id) as { e: string | null } | undefined)?.e ?? null;
	const markFailed = (id: string) => db.prepare(`UPDATE sessions SET drain_failed_at = datetime('now') WHERE session_id = ?`).run(id);
	const release = (id: string, why: string) => {
		db.prepare(`UPDATE sessions SET last_reflect_error = NULL, drain_failed_at = NULL WHERE session_id = ?`).run(id);
		console.log(`[nexus-drain] released ${id}: ${why}`);
	};

	const out: DrainResult = { attempted: 0, recovered: 0, touchedIds: [], captured: [] };
	const limit = opts.limit ?? 3;
	for (const row of rows) {
		if (out.attempted >= limit) break;
		if (!accountErrorKind(row.last_reflect_error)) continue;
		if (!row.jsonl_path || !existsSync(row.jsonl_path)) { release(row.session_id, 'transcript missing'); continue; }
		out.attempted++;
		let res: ReflectResult;
		try {
			res = await run(db, {
				session_id: row.session_id, transcript_path: row.jsonl_path,
				project: (row.cwd && resolveProjectSlug(row.cwd)) || row.project,
				cwd: row.cwd ?? undefined, force: true,
			});
		} catch (err) {
			markFailed(row.session_id);
			console.log(`[nexus-drain] ${row.session_id} threw: ${(err as Error).message}`);
			continue;
		}
		if (res.extraction_failed) {
			markFailed(row.session_id);
			const err = errorOf(row.session_id) ?? 'extraction failed';
			if (accountErrorKind(err)) { out.stoppedOn = err; break; }
			continue;
		}
		if (res.excluded_reason) {
			// The origin gate never advances a cursor, so without this the row is picked forever.
			release(row.session_id, `origin excluded (${res.excluded_reason})`);
			continue;
		}
		if (errorOf(row.session_id) === null) {
			out.recovered++;
			out.captured.push({ sessionId: row.session_id, transcriptPath: row.jsonl_path });
			db.prepare(`UPDATE sessions SET drain_failed_at = NULL WHERE session_id = ?`).run(row.session_id);
		}
		out.touchedIds.push(...res.touchedIds);
	}
	return out;
}
