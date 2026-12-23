/**
 * nexus prompt-runner — the UserPromptSubmit hook entry point.
 *
 * Reads the UserPromptSubmit payload from stdin, embeds the user's prompt,
 * recalls the few most-relevant memories (vector similarity above a floor),
 * dedups against memories already injected this session, and emits them as
 * `additionalContext`. Best-effort: any failure exits 0 with no output and
 * never blocks the prompt.
 *
 * Usage: node dist/capture/prompt-runner.js   (payload on stdin)
 */

import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import { getNexusConfig } from '../core/config.js';
import { resolveProjectSlug } from '../core/project-root.js';
import { shouldSkipRecall } from '../core/recall-gate.js';
import { ensureDaemonReady } from '../daemon-client.js';
import { lastAssistantTail } from './transcript.js';
import { takeCaptureAlert } from './capture-alert.js';

async function readStdin(): Promise<string> {
	let input = '';
	process.stdin.setEncoding('utf-8');
	for await (const chunk of process.stdin) input += chunk;
	return input;
}

const defaultStateDir = join(homedir(), '.claude', 'memories', '.recall-state');

interface InjectedEntry { id: string; evaluated: boolean }

/**
 * Loads the per-session recall-state file as a Map<memoryId, evaluated>.
 * Transparently migrates the legacy flat string[] format (pre-feedback-judge)
 * to {id, evaluated:false} entries. Missing/corrupt files return an empty map
 * — best-effort, matches the rest of this hook's failure handling.
 */
export function loadInjected(sessionId: string, stateDir: string = defaultStateDir): Map<string, boolean> {
	try {
		const raw = JSON.parse(readFileSync(join(stateDir, `${sessionId}.json`), 'utf-8'));
		const result = new Map<string, boolean>();
		if (!Array.isArray(raw)) return result;
		for (const entry of raw) {
			if (typeof entry === 'string') {
				result.set(entry, false); // legacy format
			} else if (entry && typeof entry.id === 'string') {
				result.set(entry.id, entry.evaluated === true);
			}
		}
		return result;
	} catch { return new Map(); }
}

export function saveInjected(sessionId: string, ids: Map<string, boolean>, stateDir: string = defaultStateDir): void {
	try {
		mkdirSync(stateDir, { recursive: true });
		const entries: InjectedEntry[] = [...ids.entries()].map(([id, evaluated]) => ({ id, evaluated }));
		writeFileSync(join(stateDir, `${sessionId}.json`), JSON.stringify(entries));
	} catch { /* best-effort */ }
}

/**
 * Hard ceiling on the whole hook. Every step downstream has its own timeout,
 * but they compose badly: daemon calls inherit request_timeout_ms (30 min),
 * and a cold reranker can spend a 60s readiness budget. Measured hook runs
 * were 6-12s. Recall is an optimisation — past this, ship the prompt without it.
 */
const DEADLINE_MS = 2000;

function withDeadline<T>(work: Promise<T>): Promise<T | null> {
  return Promise.race([
    work,
    new Promise<null>(resolve => setTimeout(() => resolve(null), DEADLINE_MS).unref?.()),
  ]);
}

/**
 * Search context for a prompt under recall.min_words, or null to skip recall. A short follow-up
 * ("commit and push") is common mid-conversation and carries too little text to search with alone.
 */
export function followUpContext(prompt: string, transcriptPath: string | undefined, chars: number): string | null {
	if (chars <= 0 || !transcriptPath || prompt.split(/\s+/).filter(Boolean).length < 2) return null;
	if (/^\/|</.test(prompt) || shouldSkipRecall(prompt)) return null;
	return lastAssistantTail(transcriptPath, chars) || null;
}

let alertText: string | null = null;
let emitted = false;

function writeContext(additionalContext: string): void {
	emitted = true;
	process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext } }));
}

async function main(): Promise<void> {
	let payload: { prompt?: string; session_id?: string; cwd?: string; transcript_path?: string } = {};
	try { payload = JSON.parse((await readStdin()) || '{}'); } catch { /* malformed */ }

	const prompt = (payload.prompt || '').trim();
	const sessionId = payload.session_id || '';
	// Before the gates and the config read: a short prompt or a bad config still carries it.
	// The entry point emits it alone if recall emits nothing.
	alertText = takeCaptureAlert(sessionId);
	const cfg = getNexusConfig().recall;

	// Gate 1: skip trivial prompts ("yes", "ok", "do it") — nothing to match on.
	const short = prompt.split(/\s+/).filter(Boolean).length < cfg.min_words;
	const context = short ? followUpContext(prompt, payload.transcript_path, cfg.follow_up_context_chars) : null;
	if (short && !context) return;
	if (cfg.gate === 'on' && shouldSkipRecall(prompt)) return;

	const cwd = payload.cwd || process.cwd();
	const project = resolveProjectSlug(cwd) ?? null;
	// Project records were not part of the follow-up eval: memories only for those prompts.
	const recordsCwd = context ? null : cwd;
	const injected = sessionId ? loadInjected(sessionId) : new Map<string, boolean>();
	const excludeIds = [...injected.keys()];

	function emit(markdown: string, itemIds: string[]): void {
		for (const id of itemIds) injected.set(id, false);
		if (sessionId) saveInjected(sessionId, injected);
		writeContext(alertText ? `${alertText}\n\n${markdown}` : markdown);
	}

	// Never spawn the daemon from this hook — mcp/server.ts owns spawning at
	// session start. A cold-spawn's ping+poll latency on every session's
	// first prompt would be worse than just falling back inline this once.
	const client = await withDeadline(ensureDaemonReady(getNexusConfig(), { autoSpawn: false }));
	if (client) {
		try {
			const result = await withDeadline(
				client.recallByQuery({ project, query: prompt, context, limit: 5, excludeIds, sessionId, record: false, cwd: recordsCwd })
			);
			const recordIds = result?.recordIds ?? [];
			if (result && (result.itemIds.length > 0 || recordIds.length > 0) && result.markdown.trim()) {
				emit(result.markdown, [...result.itemIds, ...recordIds]);
				// Recorded only after delivery: a result that lost the deadline race must
				// leave no ledger row, or it reads as injected and its later delivery as a repeat.
				try {
					await withDeadline(client.recordRecall({ sessionId: sessionId || null, memoryIds: result.itemIds, scores: result.scores, prompt, recordIds, recordScores: result.recordScores }));
				} catch { /* the ledger must never break the prompt */ }
			}
			return; // proxy path succeeded (even if empty) — skip the degraded fallback
		} catch { /* fall through to degraded */ }
	}

	const { openDatabase } = await import('../core/database.js');
	const { recallByQuery } = await import('../core/recall.js');
	const { recordRecallEvents } = await import('../core/recall-events.js');
	const db = openDatabase(process.env.NEXUS_DB);
	try {
		const result = await withDeadline(
			recallByQuery(db, { project, query: prompt, context, limit: 5, excludeIds, sessionId, record: false, cwd: recordsCwd })
		);
		const records = result?.records ?? [];
		if (!result || (result.items.length === 0 && records.length === 0) || !result.markdown.trim()) return;
		emit(result.markdown, [...result.items.map(i => i.memory.id), ...records.map(r => r.id)]);
		recordRecallEvents(db, {
			sessionId: sessionId || null,
			source: 'prompt',
			memoryIds: result.items.map(i => i.memory.id),
			scores: result.items.map(i => i.score),
			prompt,
		});
		recordRecallEvents(db, {
			sessionId: sessionId || null,
			source: 'archive',
			memoryIds: records.map(r => r.id),
			scores: records.map(r => r.score),
			prompt,
		});
	} finally {
		db.close();
	}
}

// Recall is best-effort — a failure must never block the prompt. Guarded so
// tool-recall-hook.ts can import the state-file helpers without running the hook.
if (process.argv[1]?.endsWith('prompt-runner.js')) {
	main().catch(() => {}).finally(() => {
		if (!emitted && alertText) writeContext(alertText);
		process.exit(0);
	});
}
