/**
 * PostToolUse hook for nexus_search / nexus_recall. Explicit tool recalls were never
 * judged: the MCP server has no session id. The hook payload does, so it records the
 * memories the tool returned in the session's recall-state file (runFeedbackPass judges
 * them at Stop/PreCompact/SessionEnd, and prompt injection skips what is already in
 * context) and ledgers them as source 'mcp'. Best-effort: always exits 0, no output.
 *
 * Usage: node dist/capture/tool-recall-hook.js   (payload on stdin)
 */
import { loadInjected, saveInjected } from './prompt-runner.js';
import { recordRecallEvents } from '../core/recall-events.js';

const ID = /(?<![A-Za-z0-9])id ([0-9a-f]{16})(?![0-9a-f])/g;

/** tool_response arrives as a string, an MCP content array, or an object wrapping one. */
export function responseText(resp: unknown): string {
	if (typeof resp === 'string') return resp;
	const parts = Array.isArray(resp) ? resp : (resp as { content?: unknown })?.content;
	if (!Array.isArray(parts)) return '';
	return parts.map(p => (p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string') ? (p as { text: string }).text : '').join('\n');
}

export function parseMemoryIds(text: string): string[] {
	return Array.from(new Set(Array.from(text.matchAll(ID), m => m[1])));
}

async function main(): Promise<void> {
	let input = '';
	process.stdin.setEncoding('utf-8');
	for await (const chunk of process.stdin) input += chunk;
	const payload = JSON.parse(input || '{}') as { session_id?: string; tool_response?: unknown };
	const sessionId = payload.session_id;
	if (!sessionId) return;
	const ids = parseMemoryIds(responseText(payload.tool_response));
	if (ids.length === 0) return;

	const { openDatabase } = await import('../core/database.js');
	const db = openDatabase(process.env.NEXUS_DB);
	try {
		const exists = db.prepare(`SELECT 1 FROM memories WHERE id = ?`);
		const injected = loadInjected(sessionId);
		const fresh = ids.filter(id => exists.get(id) && !injected.has(id));
		if (fresh.length === 0) return;
		for (const id of fresh) injected.set(id, false);
		saveInjected(sessionId, injected);
		recordRecallEvents(db, { sessionId, source: 'mcp', memoryIds: fresh });
	} finally {
		db.close();
	}
}

if (process.argv[1]?.endsWith('tool-recall-hook.js')) {
	const timer = setTimeout(() => process.exit(0), 2000);
	timer.unref?.();
	main().catch(() => {}).finally(() => process.exit(0));
}
