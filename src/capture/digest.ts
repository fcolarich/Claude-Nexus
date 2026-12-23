/**
 * Rolling session digest — one paragraph per session, searchable across
 * sessions (session-search.ts). Never a memory and never injected: it answers
 * "which session was it", and nexus_search_session drills into the transcript.
 *
 * Incremental: digest_index is this module's own transcript cursor, so each run
 * folds only the new lines into the previous digest.
 */

import Database from 'better-sqlite3';
import { existsSync, statSync } from 'fs';
import { userInfo } from 'os';
import { getNexusConfig } from '../core/config.js';
import { generateEmbedding } from '../core/embeddings.js';
import { callModelStrict } from '../core/llm.js';
import { normalize, vecToBlob } from '../core/memories.js';
import { readTranscriptWindow, chunkText } from './transcript.js';

/** ~45k tokens per call — well inside Haiku's window, with room for the prompt and previous digest. */
const DIGEST_CHUNK_CHARS = 180_000;
import { classifyOrigin } from './origin.js';
import { findMemoryInjection } from './injection-guard.js';

const SYSTEM = `You maintain a short digest of one Claude Code session so the session can be found again later by search.

Write ONE paragraph, at most 120 words, plain past tense. Lead with what the session set out to do. Name files, commands, tools, functions and other identifiers verbatim. State each decision with its reason. End with the outcome: done, unfinished, or blocked, and on what.

You may receive the previous digest and the next part of the transcript. Fold the new part into the digest: rewrite it as one paragraph, do not append, and compress older detail when space runs out.

Refer to the person as "the user", never by name. Never mention the OS, shell, model, or working directory. Output only the paragraph, no heading or preamble.`;

/**
 * The prompt rule alone leaves ~1.5% of digests naming the user, read off folder
 * paths like C:\Fran\... . Paths and slugs stay: a name glued to \ / : - or a word
 * character is an identifier, not a mention.
 */
export function scrubUserName(text: string, username = userInfo().username): string {
	if (username.length < 3 || !/^[\p{L}]+$/u.test(username)) return text;
	const name = username[0].toUpperCase() + username.slice(1);
	const rx = new RegExp(`(?<![\\\\/:\\w-])${name}('s)?(?![\\\\/\\w-])`, 'g');
	return text.replace(rx, (_m, poss: string | undefined, offset: number) => {
		const sentenceStart = offset === 0 || /[.!?]\s+$/.test(text.slice(Math.max(0, offset - 3), offset));
		return (sentenceStart ? 'The user' : 'the user') + (poss ?? '');
	});
}

/** Drops a wrapper the model sometimes adds around a sound digest: <digest> tags, a stray <br>, a "Session digest:" label. */
export function stripDigestWrapper(text: string): string {
	return text
		.replace(/^(?:\s|<\/?(?:digest|br)\s*\/?>)+|(?:\s|<\/?(?:digest|br)\s*\/?>)+$/gi, '')
		.replace(/^(?:session |updated )?digest:\s*/i, '');
}

/**
 * The model talking about its task instead of the session. Tags count only at the
 * start: `<slug>` or `List<T>` further in is normal digest content.
 */
const TASK_TALK = /^<\w+>|^(?:I(?:'m|'ll|'ve)?\s|Hmm\b|Let me\b|Here(?:'s| is)\b|Task:)|\b(?:previous|prior) digest\b|\bpart of the transcript\b|\bI'll (?:write|describe)\b/i;

export function isTaskTalk(digest: string): boolean {
	return TASK_TALK.test(digest);
}

const RETRY_NOTE = '\n\nYour last answer talked about this task. Output only the paragraph about the session: no reasoning, no tags, and no mention of the digest, the transcript or these instructions.';

export interface DigestDeps {
	model?: (system: string, user: string) => Promise<string>;
	embed?: (text: string) => Promise<Float32Array | null>;
	/** Environment for the origin gate. A sweep passes {}: its own NEXUS_NO_CAPTURE says nothing about the target session. */
	env?: NodeJS.ProcessEnv;
	/** Ignore the stored digest and cursor and digest the whole transcript again. */
	rebuild?: boolean;
}

export type DigestStatus = 'updated' | 'up-to-date' | 'no-signal' | 'no-transcript' | 'excluded' | 'rejected' | 'failed';
export interface DigestResult { session_id: string; status: DigestStatus; calls: number; detail?: string }

interface Row {
	rowid: number; session_id: string; project: string; jsonl_path: string; cwd: string | null;
	digest: string | null; digest_index: number; started_at: string | null; last_active: string | null;
}

function timestampRange(rawLines: string[]): { first: string | null; last: string | null } {
	let first: string | null = null;
	let last: string | null = null;
	for (const line of rawLines) {
		const m = /"timestamp":"([^"]+)"/.exec(line);
		if (!m) continue;
		if (!first || m[1] < first) first = m[1];
		if (!last || m[1] > last) last = m[1];
	}
	return { first, last };
}

function storeDigest(db: Database.Database, row: Pick<Row, 'rowid' | 'session_id' | 'project'>, digest: string, vec: Float32Array | null): void {
	db.prepare(`UPDATE sessions SET digest = ? WHERE session_id = ?`).run(digest, row.session_id);
	db.prepare(`DELETE FROM session_digest_fts WHERE session_id = ?`).run(row.session_id);
	db.prepare(`INSERT INTO session_digest_fts (session_id, project, digest) VALUES (?, ?, ?)`).run(row.session_id, row.project, digest);
	try {
		// Deleted even without a new vector: a stale one would hide the row from reembedMissingDigests.
		db.prepare(`DELETE FROM session_digest_vec WHERE rowid = ?`).run(row.rowid);
		// sqlite-vec rejects a bound rowid; row.rowid is a SQLite integer, so the literal is safe.
		if (vec) db.prepare(`INSERT INTO session_digest_vec(rowid, embedding) VALUES (${row.rowid}, ?)`).run(vecToBlob(normalize(vec)));
	} catch { /* vec0 unavailable — FTS still finds it */ }
}

export async function updateSessionDigest(db: Database.Database, sessionId: string, deps: DigestDeps = {}): Promise<DigestResult> {
	const model = deps.model ?? callModelStrict;
	const embed = deps.embed ?? generateEmbedding;
	const res = (status: DigestStatus, calls = 0, detail?: string): DigestResult => ({ session_id: sessionId, status, calls, detail });

	const row = db.prepare(
		`SELECT rowid, session_id, project, jsonl_path, cwd, digest, digest_index, started_at, last_active FROM sessions WHERE session_id = ?`
	).get(sessionId) as Row | undefined;
	if (!row || !row.jsonl_path || !existsSync(row.jsonl_path)) return res('no-transcript');
	if (deps.rebuild) { row.digest = null; row.digest_index = 0; }

	const origin = classifyOrigin(row.jsonl_path, row.cwd ?? 'unknown-cwd', getNexusConfig().exclude, deps.env ?? process.env);
	if (origin.excluded) return res('excluded', 0, origin.reason ?? undefined);

	const window = readTranscriptWindow(row.jsonl_path, row.digest_index);
	if (window.newLines === 0) return res('up-to-date');

	const { first, last } = timestampRange(window.rawLines);
	const advance = db.prepare(`
		UPDATE sessions SET digest_index = MAX(digest_index, @to), digest_at = datetime('now'),
			started_at = COALESCE(started_at, @first),
			last_active = CASE WHEN @last IS NOT NULL AND (last_active IS NULL OR last_active < @last) THEN @last ELSE last_active END
		WHERE session_id = @id`);

	// A trivial first window (a greeting, an aborted start) is not worth a digest yet.
	if (!row.digest && !window.hasSignal) {
		advance.run({ to: window.totalLines, first, last, id: sessionId });
		return res('no-signal');
	}

	let digest = row.digest ?? '';
	let calls = 0;
	try {
		// Coarser than extraction's 60k chunks: a summary needs no fine windows, and the
		// first 10-session trial spent up to 25 calls on one long session.
		for (const chunk of chunkText(window.text, DIGEST_CHUNK_CHARS)) {
			const user = digest
				? `Previous digest:\n${digest}\n\nNext part of the transcript:\n${chunk}`
				: `Transcript:\n${chunk}`;
			calls++;
			let out = stripDigestWrapper(await model(SYSTEM, user));
			if (isTaskTalk(out)) {
				calls++;
				out = stripDigestWrapper(await model(SYSTEM, user + RETRY_NOTE));
				if (isTaskTalk(out)) throw new Error('model wrote about its task twice');
			}
			if (!out) throw new Error('empty digest from model');
			digest = scrubUserName(out);
		}
	} catch (err) {
		// Cursor held: the next forced pass or sweep retries these lines.
		return res('failed', calls, (err as Error).message);
	}

	if (findMemoryInjection({ title: '', body: digest }).length > 0) {
		advance.run({ to: window.totalLines, first, last, id: sessionId });
		console.error(`[nexus-digest] digest for ${sessionId} rejected: injection markers`);
		return res('rejected', calls);
	}

	const vec = await embed(digest);
	db.transaction(() => {
		advance.run({ to: window.totalLines, first, last, id: sessionId });
		storeDigest(db, row, digest, vec);
	})();
	return res('updated', calls);
}

export interface DigestSweepOptions { since?: string; limit?: number; sessionId?: string; idleMinutes?: number }

/**
 * Sessions whose transcript grew past digest_index and has been quiet for a
 * while, so a sweep never races a live session's forced pass.
 */
export function selectDigestSessions(db: Database.Database, opts: DigestSweepOptions = {}): string[] {
	if (opts.sessionId) return [opts.sessionId];
	const since = opts.since ?? '2026-09-01';
	const idleMs = (opts.idleMinutes ?? 60) * 60_000;
	const rows = db.prepare(`
		SELECT session_id, jsonl_path, digest_at FROM sessions
		WHERE last_reflect_ok_at >= ? AND jsonl_path IS NOT NULL AND jsonl_path != ''
			AND (reflecting_until IS NULL OR reflecting_until < datetime('now'))
		ORDER BY last_reflect_ok_at DESC
	`).all(since) as { session_id: string; jsonl_path: string; digest_at: string | null }[];

	const out: string[] = [];
	for (const r of rows) {
		if (opts.limit !== undefined && out.length >= opts.limit) break;
		let st;
		try { st = statSync(r.jsonl_path); } catch { continue; }
		if (Date.now() - st.mtimeMs < idleMs) continue;
		// Unchanged since the last pass: skip without reading the transcript.
		if (r.digest_at && st.mtimeMs <= Date.parse(r.digest_at.replace(' ', 'T') + 'Z')) continue;
		out.push(r.session_id);
	}
	return out;
}

/**
 * Embed digests that were stored while the embedder was down. The sweep never
 * revisits them (their transcript is unchanged), so without this they stay FTS-only.
 */
export async function reembedMissingDigests(
	db: Database.Database, deps: Pick<DigestDeps, 'embed'> = {},
): Promise<{ embedded: number; missing: number; stopped: boolean }> {
	const embed = deps.embed ?? generateEmbedding;
	let rows: { rowid: number; digest: string }[];
	try {
		rows = db.prepare(`
			SELECT rowid, digest FROM sessions
			WHERE digest IS NOT NULL AND rowid NOT IN (SELECT rowid FROM session_digest_vec)
		`).all() as { rowid: number; digest: string }[];
	} catch { return { embedded: 0, missing: 0, stopped: true }; } // vec0 unavailable

	let embedded = 0;
	for (const r of rows) {
		const vec = await embed(r.digest).catch(() => null);
		// One failure means the embedder is down; the rest would each wait out the same timeout.
		if (!vec) return { embedded, missing: rows.length, stopped: true };
		db.prepare(`INSERT INTO session_digest_vec(rowid, embedding) VALUES (${r.rowid}, ?)`).run(vecToBlob(normalize(vec)));
		embedded++;
	}
	return { embedded, missing: rows.length, stopped: false };
}

export async function digestSweep(
	db: Database.Database, opts: DigestSweepOptions = {}, deps: DigestDeps = {},
	onResult?: (r: DigestResult) => void,
): Promise<Record<DigestStatus, number>> {
	const counts: Record<DigestStatus, number> = { updated: 0, 'up-to-date': 0, 'no-signal': 0, 'no-transcript': 0, excluded: 0, rejected: 0, failed: 0 };
	for (const id of selectDigestSessions(db, opts)) {
		const r = await updateSessionDigest(db, id, { env: {}, ...deps });
		counts[r.status]++;
		onResult?.(r);
	}
	return counts;
}

export interface DigestRepairPlan { rebuild: string[]; strip: string[] }

/** Stored digests written before the task-talk check: talk is rebuilt from the transcript, a mere wrapper is stripped. */
export function planDigestRepair(db: Database.Database): DigestRepairPlan {
	const plan: DigestRepairPlan = { rebuild: [], strip: [] };
	const rows = db.prepare(`SELECT session_id, digest FROM sessions WHERE digest IS NOT NULL`).all() as { session_id: string; digest: string }[];
	for (const r of rows) {
		const stripped = stripDigestWrapper(r.digest);
		if (isTaskTalk(stripped)) plan.rebuild.push(r.session_id);
		else if (stripped !== r.digest) plan.strip.push(r.session_id);
	}
	return plan;
}

export async function repairDigests(
	db: Database.Database, deps: DigestDeps = {}, onResult?: (r: DigestResult) => void,
): Promise<void> {
	const plan = planDigestRepair(db);
	const embed = deps.embed ?? generateEmbedding;
	for (const id of plan.strip) {
		const row = db.prepare(`SELECT rowid, session_id, project, digest FROM sessions WHERE session_id = ?`).get(id) as Row;
		const digest = stripDigestWrapper(row.digest!);
		const vec = await embed(digest);
		db.transaction(() => storeDigest(db, row, digest, vec))();
		onResult?.({ session_id: id, status: 'updated', calls: 0, detail: 'wrapper stripped' });
	}
	for (const id of plan.rebuild) onResult?.(await updateSessionDigest(db, id, { env: {}, ...deps, rebuild: true }));
}
