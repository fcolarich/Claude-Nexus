import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync, existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { openDatabase, initializeSchema } from '../core/database.js';
import {
	accountErrorKind, raiseCaptureAlert, pendingCaptureAlert, clearCaptureAlert, drainHeldSessions, afterReflect,
} from './capture-alert.js';
import type { ReflectResult } from './reflector.js';

const AUTH = '[llm] call failed (claude-agent-sdk/claude-haiku-5-5): Claude Code returned an error result: Failed to authenticate: OAuth session expired and could not be refreshed';
const QUOTA = "[llm] call failed: Claude Code returned an error result: You've hit your session limit · resets 12:10am";

/** Reads the alert and marks it told, as the prompt hook does after a successful write. */
function takeCaptureAlert(sessionId: string, path: string): string | null {
	const a = pendingCaptureAlert(sessionId, path);
	a?.markTold();
	return a?.text ?? null;
}

function tmp(): string { return mkdtempSync(join(tmpdir(), 'nexus-alert-')); }

function freshDb() {
	const db = openDatabase(':memory:');
	initializeSchema(db);
	return db;
}

function held(db: ReturnType<typeof freshDb>, id: string, error: string | null, jsonl: string, lastActive: string) {
	db.prepare(`INSERT INTO sessions (session_id, project, jsonl_path, status, last_active, last_reflect_error) VALUES (?, 'p', ?, 'dead', ?, ?)`)
		.run(id, jsonl, lastActive, error);
}

const ok = (id: string, extra: Partial<ReflectResult> = {}): ReflectResult => ({
	session_id: id, project: 'p', newLines: 10, extracted: 1, inserted: 1, merged: 0, touchedIds: [`m-${id}`], skipped: false, ...extra,
});

// What a real successful reflect() does to a held row: the cursor advance clears the error.
const advanced = (db: ReturnType<typeof freshDb>, id: string, extra: Partial<ReflectResult> = {}) => {
	db.prepare(`UPDATE sessions SET last_reflect_error = NULL WHERE session_id = ?`).run(id);
	return ok(id, extra);
};

const errOf = (db: ReturnType<typeof freshDb>, id: string) =>
	db.prepare(`SELECT last_reflect_error e, drain_failed_at f FROM sessions WHERE session_id = ?`).get(id) as { e: string | null; f: string | null };

describe('accountErrorKind', () => {
	it('classifies auth, quota and other failures', () => {
		expect(accountErrorKind(AUTH)).toBe('auth');
		expect(accountErrorKind(QUOTA)).toBe('quota');
		expect(accountErrorKind('[llm] call failed: model endpoint HTTP 500')).toBeNull();
		expect(accountErrorKind('unparseable JSON from model')).toBeNull();
		expect(accountErrorKind(null)).toBeNull();
		// A 401/429 of an openai-compatible endpoint is not the Claude account's.
		expect(accountErrorKind('[llm] call failed (openai-compatible/qwen): model endpoint HTTP 401')).toBeNull();
		expect(accountErrorKind('[llm] call failed (openai-compatible/qwen): model endpoint HTTP 429')).toBeNull();
		expect(accountErrorKind('[llm] call failed (claude-agent-sdk/haiku): API Error: 401 unauthorized')).toBe('auth');
		expect(accountErrorKind('[llm] call failed (claude-agent-sdk/haiku): parse error at line 401')).toBeNull();
		// Bare mentions are not account failures (e.g. a tool error naming an OAuth flow).
		expect(accountErrorKind('[llm] call failed: tool output mentioned the oauth redirect and /login page')).toBeNull();
	});
});

describe('capture alert file', () => {
	it('shows an auth alert once per session and keeps since across repeats', () => {
		const path = join(tmp(), 'capture-alert.json');
		raiseCaptureAlert('auth', AUTH, path, new Date('2026-12-08T00:00:00Z'));
		raiseCaptureAlert('auth', AUTH, path, new Date('2026-12-09T00:00:00Z'));
		const first = takeCaptureAlert('s1', path);
		expect(first).toContain('2026-12-08T00:00:00.000Z');
		expect(first).toContain('/login');
		expect(takeCaptureAlert('s1', path)).toBeNull();
		expect(takeCaptureAlert('s2', path)).not.toBeNull();
		clearCaptureAlert(path);
		expect(existsSync(path)).toBe(false);
		expect(takeCaptureAlert('s3', path)).toBeNull();
	});

	it('tells a session again only when a new alert is raised, and never with NEXUS_NO_CAPTURE', () => {
		const path = join(tmp(), 'capture-alert.json');
		raiseCaptureAlert('auth', AUTH, path, new Date('2026-12-08T00:00:00Z'));
		expect(takeCaptureAlert('s1', path)).not.toBeNull();
		clearCaptureAlert(path);
		raiseCaptureAlert('auth', AUTH, path, new Date('2026-12-10T00:00:00Z'));
		expect(takeCaptureAlert('s1', path)).toContain('2026-12-10');
		const prev = process.env.NEXUS_NO_CAPTURE;
		process.env.NEXUS_NO_CAPTURE = '1';
		try { expect(takeCaptureAlert('s2', path)).toBeNull(); }
		finally { if (prev === undefined) delete process.env.NEXUS_NO_CAPTURE; else process.env.NEXUS_NO_CAPTURE = prev; }
	});

	it('keeps the alert pending until it is marked told', () => {
		const path = join(tmp(), 'capture-alert.json');
		raiseCaptureAlert('auth', AUTH, path);
		expect(pendingCaptureAlert('s1', path)).not.toBeNull();
		const again = pendingCaptureAlert('s1', path);
		expect(again).not.toBeNull();
		again?.markTold();
		expect(pendingCaptureAlert('s1', path)).toBeNull();
	});

	it('never shows a quota alert (it resets on its own)', () => {
		const path = join(tmp(), 'capture-alert.json');
		raiseCaptureAlert('quota', QUOTA, path);
		expect(takeCaptureAlert('s1', path)).toBeNull();
	});
});

describe('drainHeldSessions', () => {
	it('retries account-error sessions newest first, up to the limit, skipping other errors', async () => {
		const db = freshDb();
		const dir = tmp();
		const t = (n: string) => { const p = join(dir, `${n}.jsonl`); writeFileSync(p, '{}\n'); return p; };
		held(db, 'old', AUTH, t('old'), '2026-11-01');
		held(db, 'new', QUOTA, t('new'), '2026-11-03');
		held(db, 'json', 'unparseable JSON', t('json'), '2026-11-04');
		held(db, 'mid', AUTH, t('mid'), '2026-11-02');
		held(db, 'self', AUTH, t('self'), '2026-11-05');
		const seen: string[] = [];
		const r = await drainHeldSessions(db, { excludeSessionId: 'self', limit: 2 }, async (d, o) => { seen.push(o.session_id); return advanced(d, o.session_id); });
		expect(seen).toEqual(['new', 'mid']);
		expect(r).toMatchObject({ attempted: 2, recovered: 2, touchedIds: ['m-new', 'm-mid'] });
		expect(r.captured).toEqual([
			{ sessionId: 'new', transcriptPath: join(dir, 'new.jsonl') },
			{ sessionId: 'mid', transcriptPath: join(dir, 'mid.jsonl') },
		]);
	});

	it('does not count a run that left the cursor held (deferred, busy) as recovered', async () => {
		const db = freshDb();
		const p = join(tmp(), 'a.jsonl'); writeFileSync(p, '{}\n');
		held(db, 'a', AUTH, p, '2026-11-01');
		const r = await drainHeldSessions(db, {}, async (_d, o) => ok(o.session_id, { skipped: true, deferred: true, touchedIds: [] }));
		expect(r).toMatchObject({ attempted: 1, recovered: 0, captured: [] });
	});

	it('stops on another account error and backs the failed session off', async () => {
		const db = freshDb();
		const dir = tmp();
		for (const [id, day] of [['a', '03'], ['b', '02'], ['c', '01']] as const) {
			const p = join(dir, `${id}.jsonl`); writeFileSync(p, '{}\n');
			held(db, id, AUTH, p, `2026-11-${day}`);
		}
		const seen: string[] = [];
		const r = await drainHeldSessions(db, { limit: 5 }, async (d, o) => {
			seen.push(o.session_id);
			return o.session_id === 'b' ? ok(o.session_id, { extraction_failed: true, skipped: true, touchedIds: [] }) : advanced(d, o.session_id);
		});
		expect(seen).toEqual(['a', 'b']);
		expect(r.recovered).toBe(1);
		expect(r.stoppedOn).toContain('authenticate');
		expect(errOf(db, 'b').f).not.toBeNull();

		// Next drain: 'b' is inside its backoff, so only 'c' is tried.
		const next: string[] = [];
		await drainHeldSessions(db, { limit: 5 }, async (d, o) => { next.push(o.session_id); return advanced(d, o.session_id); });
		expect(next).toEqual(['c']);

		// Past the backoff it is tried again, after never-tried sessions.
		db.prepare(`UPDATE sessions SET drain_failed_at = datetime('now', '-7 hours') WHERE session_id = 'b'`).run();
		const later: string[] = [];
		await drainHeldSessions(db, { limit: 5 }, async (d, o) => { later.push(o.session_id); return advanced(d, o.session_id); });
		expect(later).toEqual(['b']);
		expect(errOf(db, 'b')).toEqual({ e: null, f: null });
	});

	it('keeps going past a session that throws or fails on its own', async () => {
		const db = freshDb();
		const dir = tmp();
		for (const [id, day] of [['a', '03'], ['b', '02'], ['c', '01']] as const) {
			const p = join(dir, `${id}.jsonl`); writeFileSync(p, '{}\n');
			held(db, id, AUTH, p, `2026-11-${day}`);
		}
		const seen: string[] = [];
		const r = await drainHeldSessions(db, { limit: 5 }, async (d, o) => {
			seen.push(o.session_id);
			if (o.session_id === 'a') throw new Error('transcript parse blew up');
			if (o.session_id === 'b') {
				d.prepare(`UPDATE sessions SET last_reflect_error = 'unparseable JSON from model' WHERE session_id = 'b'`).run();
				return ok('b', { extraction_failed: true, skipped: true, touchedIds: [] });
			}
			return advanced(d, o.session_id);
		});
		expect(seen).toEqual(['a', 'b', 'c']);
		expect(r).toMatchObject({ attempted: 3, recovered: 1 });
		expect(r.stoppedOn).toBeUndefined();
		expect(errOf(db, 'a').f).not.toBeNull();
	});

	it('releases a session whose transcript is gone or whose origin is excluded', async () => {
		const db = freshDb();
		const dir = tmp();
		held(db, 'gone', AUTH, join(dir, 'missing.jsonl'), '2026-11-02');
		const p = join(dir, 'excl.jsonl'); writeFileSync(p, '{}\n');
		held(db, 'excl', AUTH, p, '2026-11-01');
		const fn = async (_db: unknown, o: { session_id: string }) => ok(o.session_id, { skipped: true, excluded_reason: 'scheduled-task', touchedIds: [] });
		await drainHeldSessions(db, {}, fn as never);
		const again: string[] = [];
		await drainHeldSessions(db, {}, async (_db, o) => { again.push(o.session_id); return ok(o.session_id); });
		expect(again).toEqual([]);
		expect(errOf(db, 'excl').e).toBeNull();
		expect(errOf(db, 'gone').e).toBeNull();
	});
});

describe('afterReflect', () => {
	it('raises the alert on an auth failure, clears and drains on success, ignores skipped runs', async () => {
		const db = freshDb();
		const alertPath = join(tmp(), 'capture-alert.json');
		const p = join(tmp(), 'h.jsonl'); writeFileSync(p, '{}\n');
		held(db, 'me', AUTH, p, '2026-11-02');
		held(db, 'other', AUTH, p, '2026-11-01');

		expect(await afterReflect(db, 'me', ok('me', { extraction_failed: true, skipped: true }), { alertPath })).toBeNull();
		expect(existsSync(alertPath)).toBe(true);

		const drainedOnSkip: string[] = [];
		const skip = await afterReflect(db, 'me', ok('me', { skipped: true, deferred: true }), { alertPath, reflectFn: async (_d, o) => { drainedOnSkip.push(o.session_id); return ok(o.session_id); } });
		expect(skip).toBeNull();
		expect(drainedOnSkip).toEqual([]);
		expect(existsSync(alertPath)).toBe(true);

		const r = await afterReflect(db, 'me', ok('me'), { alertPath, reflectFn: async (d, o) => advanced(d, o.session_id) });
		expect(existsSync(alertPath)).toBe(false);
		expect(r).toMatchObject({ attempted: 1, recovered: 1 });
	});
});
