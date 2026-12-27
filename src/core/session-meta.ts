import Database from 'better-sqlite3';
import { existsSync, readdirSync } from 'fs';
import { dirname, join } from 'path';
import { generateTitle } from '../indexer/session-titles.js';
import { transcriptLines } from '../capture/transcript.js';

export interface SessionMeta {
	sessionId: string | null;
	gitBranch: string | null;
	slug: string | null;
	startedAt: string | null;
	lastActive: string | null;
	/** First user message, truncated: what the session was started for. */
	summary: string | null;
	title: string | null;
	messageCount: number;
	subagentCount: number;
}

/** Metadata of one Claude Code transcript. Null when the file is missing, unreadable or empty. */
export function readSessionMeta(jsonlPath: string): SessionMeta | null {
	const head: string[] = [];
	let last = '';
	let messageCount = 0;
	try {
		for (const line of transcriptLines(jsonlPath)) {
			if (!line.trim()) continue;
			if (messageCount++ < 20) head.push(line);
			last = line;
		}
	} catch {
		return null;
	}
	if (messageCount === 0) return null;

	const meta: SessionMeta = {
		sessionId: null, gitBranch: null, slug: null, startedAt: null, lastActive: null,
		summary: null, title: null, messageCount, subagentCount: 0,
	};
	for (const line of head) {
		try {
			const entry = JSON.parse(line);
			if (entry.sessionId && !meta.sessionId) meta.sessionId = entry.sessionId;
			if (entry.timestamp && !meta.startedAt) meta.startedAt = entry.timestamp;
			if (entry.gitBranch && !meta.gitBranch) meta.gitBranch = entry.gitBranch;
			if (entry.slug && !meta.slug) meta.slug = entry.slug;
			if (entry.type === 'user' && !meta.summary && entry.message?.content) {
				const c = entry.message.content;
				const text = typeof c === 'string' ? c : Array.isArray(c) ? c.find((p: { type?: string }) => p.type === 'text')?.text || '' : '';
				if (text) meta.summary = text.slice(0, 200);
			}
		} catch { /* skip a malformed line */ }
	}
	try { meta.lastActive = JSON.parse(last).timestamp || null; } catch { /* partial last line */ }
	meta.title = meta.summary ? generateTitle(meta.summary) : null;

	const subagentDir = join(dirname(jsonlPath), 'subagents');
	if (existsSync(subagentDir)) meta.subagentCount = readdirSync(subagentDir).filter((f) => f.endsWith('.meta.json')).length;
	return meta;
}

/**
 * Fill a session row's metadata from its transcript. Capture creates rows with only id, project
 * and path, and the full indexer rarely runs, so without this they never get dates, counts or a title.
 * Never touches project, status or a custom title. The first user message always wins as summary,
 * which also repairs summaries the old session monitor overwrote with a pending prompt.
 */
export function refreshSessionMeta(db: Database.Database, sessionId: string, jsonlPath: string): boolean {
	const m = readSessionMeta(jsonlPath);
	if (!m) return false;
	return db.prepare(`
		UPDATE sessions SET
			git_branch = COALESCE(git_branch, @gitBranch),
			slug = COALESCE(slug, @slug),
			started_at = COALESCE(started_at, @startedAt),
			last_active = CASE WHEN @lastActive IS NOT NULL AND (last_active IS NULL OR last_active < @lastActive) THEN @lastActive ELSE last_active END,
			message_count = @messageCount,
			subagent_count = @subagentCount,
			summary = COALESCE(@summary, summary),
			title = COALESCE(custom_title, @title, title)
		WHERE session_id = @id
	`).run({ ...m, id: sessionId }).changes > 0;
}
