#!/usr/bin/env node
/**
 * Would recall on short follow-up prompts inject useful memories (FEAT-20261020000217-61)?
 *
 * recall-eval-corpus.jsonl keeps only queries with relevant memories, which hides false injections.
 * This runs on every sampled follow-up, relevant or not, and has Opus label what was injected.
 * `prompt` rows (6+ words, as production recalls today) are the precision to match.
 *
 *   node scripts/refresh-eval-corpus.mjs --sample-only --out .flow/samples.jsonl
 *   node scripts/follow-up-eval.mjs --db <snapshot> --samples .flow/samples.jsonl [--prompts 60] [--context 200]
 */
import { readFileSync } from 'node:fs';
import { openDatabase } from '../dist/core/database.js';
import { callModelAs, parseJsonLoose } from '../dist/core/llm.js';
import { recallByQuery } from '../dist/core/recall.js';
import { shouldSkipRecall } from '../dist/core/recall-gate.js';

process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1';
const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
const db = openDatabase(arg('db'));
const CONTEXT = Number(arg('context', 200));
const samples = readFileSync(arg('samples'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const rows = [...samples.filter((r) => r.stratum === 'follow-up'), ...samples.filter((r) => r.stratum === 'prompt').slice(0, Number(arg('prompts', 60)))];

const LABEL = `You judge a memory store used by a coding assistant. Given a user's message to the assistant and a list of stored memories, mark each memory RELEVANT if injecting it alongside that message would genuinely help the assistant respond (it states a fact, rule, decision or pitfall that applies to what the user asked). Topical overlap alone is not enough. Respond with strict JSON only: {"relevant": [<numbers of relevant memories>]}.`;

const cases = [];
for (const r of rows) {
	const follow = r.stratum === 'follow-up';
	const kind = follow ? (shouldSkipRecall(r.query) ? 'follow-up, gated' : 'follow-up') : 'prompt';
	const res = await recallByQuery(db, {
		project: r.project ?? '', record: false,
		query: r.query, context: follow ? r.context.slice(-CONTEXT) : null,
	});
	cases.push({ ...r, kind, mems: res.items.map((i) => ({ ...i.memory, score: i.score })) });
}
db.close();

const todo = cases.filter((c) => c.mems.length);
for (let i = 0; i < todo.length; i += 4) {
	await Promise.all(todo.slice(i, i + 4).map(async (c) => {
		const list = c.mems.map((m, k) => `[${k + 1}] (${m.memory_type}, ${m.scope}) ${m.title}\n${m.body.slice(0, 450)}`).join('\n\n');
		const prev = c.context ? `End of the assistant's previous message (context only; judge against what the user now asks):\n${c.context}\n\n` : '';
		const raw = await callModelAs('opus', LABEL, `${prev}User message (project ${c.project}):\n${c.query}\n\nMemories:\n${list}`).catch(() => '');
		const nums = parseJsonLoose(raw)?.relevant;
		c.good = Array.isArray(nums) ? new Set(nums) : null;
	}));
}
console.log('kind              queries  with_injection  injected  relevant  precision  queries_helped');
for (const kind of ['prompt', 'follow-up', 'follow-up, gated']) {
	const all = cases.filter((c) => c.kind === kind);
	const inj = all.filter((c) => c.mems.length && c.good);
	const n = inj.reduce((s, c) => s + c.mems.length, 0), g = inj.reduce((s, c) => s + c.good.size, 0);
	console.log(`${kind.padEnd(17)} ${String(all.length).padEnd(8)} ${String(inj.length).padEnd(15)} ${String(n).padEnd(9)} ${String(g).padEnd(9)} ${(g / Math.max(1, n)).toFixed(3).padEnd(10)} ${inj.filter((c) => c.good.size).length}`);
}
console.log(`unlabelled: ${todo.filter((c) => !c.good).length}\n`);
for (const c of todo.filter((x) => x.kind !== 'prompt')) for (const [k, m] of c.mems.entries()) console.log(`${c.good?.has(k + 1) ? '+' : '-'} ${m.score.toFixed(2)} "${c.query}" -> ${m.title.slice(0, 90)}`);
