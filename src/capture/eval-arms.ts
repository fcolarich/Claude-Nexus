/**
 * Building blocks for the extraction-arms experiment (scripts/eval-arms-*.mjs):
 * the shared pass-2 filter prompt and its verdict parser, blinding for the judge
 * and the human-check file, and a fork-aware Agent SDK call that reports the
 * token usage the cache analysis needs. Nothing here is used by production capture.
 */

import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { parseJsonLoose } from '../core/llm.js';
import { SYSTEM_PROMPT, EXTRACT_INSTRUCTION, type MemoryCandidate } from './extract.js';

/**
 * System prompt for every forked call. The production extraction rules cannot sit in the
 * system prompt of a fork: with them there, both models ignore "Reply OK" in the load turn,
 * extract anyway, and every fork then carries its parent's own answer in its history.
 */
export const NEUTRAL_SYSTEM = 'You are a careful reader of Claude Code session transcripts. Follow the instructions in each user message exactly.';

/** Turn 2 of A1/A2: the production system prompt moved into the user message, then the production closing line. */
export function buildForkExtractTurn(): string {
	return `${SYSTEM_PROMPT}\n\n${EXTRACT_INSTRUCTION}`;
}

/** Stable id of a candidate across arms and modes: identical title and body are the same memory. */
export function candidateKey(c: Pick<MemoryCandidate, 'title' | 'body'>): string {
	const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
	return createHash('sha1').update(`${norm(c.title)}\n${norm(c.body)}`).digest('hex').slice(0, 12);
}

export const PASS2_REASONS = ['derivable', 'narration', 'no_trigger', 'out_of_scope', 'unsupported', 'duplicate', 'ok'] as const;
export type Pass2Reason = (typeof PASS2_REASONS)[number];
export interface Pass2Verdict { id: number; verdict: 'keep' | 'discard'; reason: Pass2Reason }

/** The same filter text for all four two-pass arms, so only the model differs. */
export function buildPass2Prompt(cands: MemoryCandidate[]): string {
	const list = cands.map((c, i) => `${i + 1}. [${c.memory_type}, ${c.scope}] ${c.title}\n   ${c.body}`).join('\n');
	return `Below are ${cands.length} candidate memories extracted from the session transcript above. Decide for each whether it should be kept.

Keep a candidate only if ALL of these hold:
1. Durable and not derivable: it would still be true and useful in a future, unrelated session, and a reader could not get it by reading the code.
2. Actionable: it states or implies a trigger (when this situation arises) and what to do or avoid.
3. Scope and topic fit: its scope fits (global only for facts about the user or their tooling everywhere), and it is about this user's code, tools or working preferences, not general knowledge or book-derived principles.
4. Supported: the transcript above actually supports it.

Candidates:
${list}

Do not rewrite candidates and do not add new ones. Reply with a JSON array only, one object per candidate, no prose and no fences:
[{"id": 1, "verdict": "keep" | "discard", "reason": "<code>"}]
reason is one of: ${PASS2_REASONS.join(', ')} ("ok" for keep; for discard the main failing criterion; "duplicate" if it restates another candidate).`;
}

export interface Pass2Parse {
	/** False when the answer is not an array or any of ids 1..n has no valid verdict; such an arm result is excluded, never treated as keep-all. */
	ok: boolean;
	verdicts: Pass2Verdict[];
	dropped: number;
}

export function parsePass2Verdicts(raw: string, n: number): Pass2Parse {
	if (n === 0) return { ok: true, verdicts: [], dropped: 0 };
	const parsed = parseJsonLoose(raw);
	if (!Array.isArray(parsed)) return { ok: false, verdicts: [], dropped: 0 };

	const seen = new Map<number, Pass2Verdict>();
	let dropped = 0;
	for (const item of parsed) {
		const o = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
		const id = typeof o.id === 'number' ? o.id : Number(o.id);
		if (!Number.isInteger(id) || id < 1 || id > n || seen.has(id) || (o.verdict !== 'keep' && o.verdict !== 'discard')) {
			dropped++;
			continue;
		}
		const reason = PASS2_REASONS.includes(o.reason as Pass2Reason) ? (o.reason as Pass2Reason) : o.verdict === 'keep' ? 'ok' : 'no_trigger';
		seen.set(id, { id, verdict: o.verdict, reason });
	}
	const verdicts = [...seen.values()].sort((a, b) => a.id - b.id);
	return { ok: verdicts.length === n, verdicts, dropped };
}

export interface Blinded<T> { bid: string; item: T }

function mulberry32(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** Shuffle with a seed and hand out opaque ids; `key` maps each id back to the index in `items`. */
export function blind<T>(items: T[], seed: number): { entries: Blinded<T>[]; key: Record<string, number> } {
	const rand = mulberry32(seed);
	const order = items.map((_, i) => i);
	for (let i = order.length - 1; i > 0; i--) {
		const j = Math.floor(rand() * (i + 1));
		[order[i], order[j]] = [order[j], order[i]];
	}
	const key: Record<string, number> = {};
	const entries = order.map((idx, pos) => {
		const bid = `m${String(pos + 1).padStart(3, '0')}`;
		key[bid] = idx;
		return { bid, item: items[idx] };
	});
	return { entries, key };
}

export function unblind<T>(items: T[], key: Record<string, number>, bid: string): T | undefined {
	const idx = key[bid];
	return idx === undefined ? undefined : items[idx];
}

export interface CallUsage { input: number; cacheRead: number; cacheCreate: number; output: number }
export interface ForkCallResult { text: string; sessionId: string; usage: CallUsage; costUSD: number; ms: number }

export interface ForkCallOpts {
	model: string;
	system: string;
	/** Scratch directory: keeps SDK session files out of real project dirs. */
	cwd: string;
	/** Continue from this session in a fork (cache is shared only with the same model). */
	resume?: string;
	timeoutMs?: number;
}

/** Where the SDK stores a session file for `cwd`. */
export function sessionFilePath(cwd: string, sessionId: string): string {
	return join(homedir(), '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${sessionId}.jsonl`);
}

export function deleteSessionFiles(cwd: string, sessionIds: string[]): void {
	for (const id of sessionIds) rmSync(sessionFilePath(cwd, id), { force: true });
}

/** One turn, thinking off, no tools. Throws on an error result or a timeout; never returns a half result. */
export async function forkCall(prompt: string, o: ForkCallOpts): Promise<ForkCallResult> {
	const t0 = Date.now();
	const ac = new AbortController();
	const drain = async (): Promise<ForkCallResult> => {
		let sessionId = '';
		for await (const m of query({
			prompt,
			options: {
				model: o.model,
				systemPrompt: o.system,
				tools: [],
				strictMcpConfig: true,
				thinking: { type: 'disabled' },
				maxTurns: 1,
				settingSources: [],
				cwd: o.cwd,
				abortController: ac,
				...(o.resume ? { resume: o.resume, forkSession: true } : {}),
			},
		})) {
			if (m.type === 'system' && m.subtype === 'init') sessionId = m.session_id;
			if (m.type === 'result') {
				if (m.subtype !== 'success') throw new Error(`sdk result ${m.subtype}`);
				const u = m.usage;
				return {
					text: m.result ?? '',
					sessionId: sessionId || m.session_id,
					usage: { input: u.input_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheCreate: u.cache_creation_input_tokens ?? 0, output: u.output_tokens ?? 0 },
					costUSD: m.total_cost_usd ?? 0,
					ms: Date.now() - t0,
				};
			}
		}
		throw new Error('sdk ended without a result');
	};

	// Same hard timer as llm.ts: a wedged CLI never rejects, it just stops yielding.
	let timer: ReturnType<typeof setTimeout> | undefined;
	const expiry = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			ac.abort();
			reject(new Error(`fork call exceeded ${o.timeoutMs ?? 300_000}ms`));
		}, o.timeoutMs ?? 300_000);
	});
	const drained = drain();
	drained.catch(() => {});
	try {
		return await Promise.race([drained, expiry]);
	} finally {
		clearTimeout(timer);
	}
}
