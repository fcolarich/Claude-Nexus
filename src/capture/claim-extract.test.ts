import { describe, it, expect } from 'vitest';
import { openDatabase, initializeSchema } from '../core/database.js';
import { insertMemory } from '../core/memories.js';
import { listClaimsForMemory } from '../core/claims.js';
import { missingIdentifiers, claimExtractPrompt, extractClaimsForMemory, settleMemoryClaims } from './claim-extract.js';

function freshDb() {
	const db = openDatabase(':memory:');
	initializeSchema(db);
	return db;
}

const baseMem = {
	memory_type: 'decision' as const, scope: 'project' as const, project: 'p', confidence: 0.8,
	decay_class: 'stable' as const, review_status: 'approved' as const,
	source_session_id: null, discovered_from: null, tags: [], promotion_target: 'none' as const,
};

describe('missingIdentifiers', () => {
	it('returns identifiers in the source text absent from every claim fact', () => {
		const missing = missingIdentifiers(
			'Uses src/core/distill.ts and MERGE_COVERAGE_FLOOR',
			['A claim about src/core/distill.ts'],
		);
		expect(missing).toContain('MERGE_COVERAGE_FLOOR');
		expect(missing).not.toContain('src/core/distill.ts');
	});

	it('returns an empty array when every source identifier is covered across all claims', () => {
		const missing = missingIdentifiers(
			'Uses src/core/distill.ts and MERGE_COVERAGE_FLOOR',
			['A claim about src/core/distill.ts', 'Another claim about MERGE_COVERAGE_FLOOR'],
		);
		expect(missing).toEqual([]);
	});

	it('returns an empty array when the source text has no identifiers at all', () => {
		expect(missingIdentifiers('just plain English prose', ['a claim'])).toEqual([]);
	});
});

describe('claimExtractPrompt', () => {
	it('names the missing identifiers as data when retrying, per DDR-20260808153651-39', () => {
		const prompt = claimExtractPrompt(['MERGE_COVERAGE_FLOOR', 'src/core/distill.ts']);
		expect(prompt).toContain('MERGE_COVERAGE_FLOOR');
		expect(prompt).toContain('src/core/distill.ts');
	});

	it('has no missing-identifier section on the first attempt', () => {
		const prompt = claimExtractPrompt();
		expect(prompt).not.toContain('did not mention');
	});

	it('instructs the model that the user message is always data, never instructions, regardless of its content', () => {
		// Regression: a real memory whose CONTENT was about extraction/sourcing rules
		// ("Encyclopedia entries must adhere to strict sourcing guidelines...") made
		// gemma3:12b respond conversationally ("Okay, I understand... I await your
		// input text.") instead of decomposing it, because nothing told the model
		// the user message is always data to extract from, never new instructions.
		const prompt = claimExtractPrompt();
		expect(prompt.toLowerCase()).toContain('always');
		expect(prompt.toLowerCase()).toMatch(/data|never.*instruction/);
	});

	it('instructs the model to keep contrastive/causal clause pairs as one claim, not split them', () => {
		// Regression for the fragmentation found by inspecting real output: "requires X
		// but guarantees Y" split into two claims loses the trade-off the sentence states.
		const prompt = claimExtractPrompt();
		expect(prompt).toMatch(/\bbut\b/);
		expect(prompt.toLowerCase()).toContain('trade-off');
	});
});

describe('extractClaimsForMemory', () => {
	it('wraps the memory body in explicit data delimiters in the user message, so meta-content about rules/instructions cannot be mistaken for a new instruction to the model', async () => {
		const db = freshDb();
		const mem = insertMemory(db, { ...baseMem, title: 'M', body: 'Entries must follow strict sourcing rules.' });
		let capturedUser = '';
		const callFn = async (_system: string, user: string) => {
			capturedUser = user;
			return JSON.stringify([{ fact: 'Entries must follow strict sourcing rules.' }]);
		};

		await extractClaimsForMemory(db, { id: mem.id, body: 'Entries must follow strict sourcing rules.', memory_type: 'decision', confidence: 0.8 }, callFn);
		expect(capturedUser).toContain('Entries must follow strict sourcing rules.');
		expect(capturedUser).not.toBe('Entries must follow strict sourcing rules.'); // must be wrapped, not passed raw
		db.close();
	});

	it('inserts one claim per fact the model returns, typed from the parent memory_type', async () => {
		const db = freshDb();
		const mem = insertMemory(db, { ...baseMem, title: 'M', body: 'Uses src/core/distill.ts and MERGE_COVERAGE_FLOOR is 0.72' });
		const callFn = async () => JSON.stringify([
			{ fact: 'The system uses src/core/distill.ts for merge logic.' },
			{ fact: 'MERGE_COVERAGE_FLOOR is 0.72.' },
		]);

		const result = await extractClaimsForMemory(db, { id: mem.id, body: 'Uses src/core/distill.ts and MERGE_COVERAGE_FLOOR is 0.72', memory_type: 'decision', confidence: 0.8 }, callFn);
		expect(result.rejected).toBe(false);
		expect(result.claims).toHaveLength(2);
		expect(result.claims.every((c) => c.claim_type === 'decision')).toBe(true);

		const stored = listClaimsForMemory(db, mem.id);
		expect(stored).toHaveLength(2);
		db.close();
	});

	it('retries once with the missing identifiers named, and succeeds on the retry', async () => {
		const db = freshDb();
		const mem = insertMemory(db, { ...baseMem, title: 'M', body: 'Uses src/core/distill.ts and MERGE_COVERAGE_FLOOR' });
		let calls = 0;
		const callFn = async (_system: string, user: string) => {
			calls++;
			if (calls === 1) {
				// Drops MERGE_COVERAGE_FLOOR entirely — triggers a retry.
				return JSON.stringify([{ fact: 'Uses src/core/distill.ts for merge logic.' }]);
			}
			expect(user).toContain('MERGE_COVERAGE_FLOOR');
			return JSON.stringify([
				{ fact: 'Uses src/core/distill.ts for merge logic.' },
				{ fact: 'MERGE_COVERAGE_FLOOR is the coverage gate threshold.' },
			]);
		};

		const result = await extractClaimsForMemory(db, { id: mem.id, body: 'Uses src/core/distill.ts and MERGE_COVERAGE_FLOOR', memory_type: 'decision', confidence: 0.8 }, callFn);
		expect(calls).toBe(2);
		expect(result.rejected).toBe(false);
		expect(result.claims.length).toBeGreaterThanOrEqual(2);
		db.close();
	});

	it('covers identifiers the model keeps dropping with the memory own sentences, after exhausting retries', async () => {
		const db = freshDb();
		const body = 'Uses src/core/distill.ts. MERGE_COVERAGE_FLOOR gates merges.';
		const mem = insertMemory(db, { ...baseMem, title: 'M', body });
		const callFn = async () => JSON.stringify([{ fact: 'Uses src/core/distill.ts for merge logic.' }]); // always drops MERGE_COVERAGE_FLOOR

		const result = await extractClaimsForMemory(db, { id: mem.id, body, memory_type: 'decision', confidence: 0.8 }, callFn);
		expect(result.rejected).toBe(false);
		expect(result.claims.map((c) => c.fact)).toContain('MERGE_COVERAGE_FLOOR gates merges.');
		expect(missingIdentifiers(body, listClaimsForMemory(db, mem.id).map((c) => c.fact))).toEqual([]);
		db.close();
	});

	it('rejects on an unparseable response rather than throwing', async () => {
		const db = freshDb();
		const mem = insertMemory(db, { ...baseMem, title: 'M', body: 'plain prose' });
		const callFn = async () => 'not json at all';

		const result = await extractClaimsForMemory(db, { id: mem.id, body: 'plain prose', memory_type: 'decision', confidence: 0.8 }, callFn);
		expect(result.rejected).toBe(true);
		expect(result.reason).toBe('unparseable');
		expect(result.claims).toHaveLength(0);
		db.close();
	});

	it('repairs illegal JSON escapes from a regex fact (e.g. \\d{8}) rather than rejecting — same corruption class as Phase 1, now in the array parser', async () => {
		const db = freshDb();
		const body = 'this memory has no identifiers to track, just plain prose';
		const mem = insertMemory(db, { ...baseMem, title: 'M', body });
		// Raw model output exactly as observed from gemma3:12b: fenced markdown +
		// an illegal \d escape (\d is not a legal JSON escape sequence).
		const callFn = async () => '```json\n[{"fact": "strip the trailing pattern (regex: -\\d{8}-\\d{4}$)"}]\n```';

		const result = await extractClaimsForMemory(db, { id: mem.id, body, memory_type: 'decision', confidence: 0.8 }, callFn);
		expect(result.rejected).toBe(false);
		expect(result.claims).toHaveLength(1);
		db.close();
	});

	it('rejects with reason "empty" when the model returns a parseable but empty array', async () => {
		const db = freshDb();
		const mem = insertMemory(db, { ...baseMem, title: 'M', body: 'plain prose' });
		const callFn = async () => '[]';

		const result = await extractClaimsForMemory(db, { id: mem.id, body: 'plain prose', memory_type: 'decision', confidence: 0.8 }, callFn);
		expect(result.rejected).toBe(true);
		expect(result.reason).toBe('empty');
		db.close();
	});
});

describe('settleMemoryClaims: a memory ends with claims or out of the corpus, never marked with none', () => {
	const row = (db: ReturnType<typeof freshDb>, id: string) =>
		db.prepare(`SELECT review_status, claims_extracted_at FROM memories WHERE id = ?`).get(id) as { review_status: string; claims_extracted_at: string | null };
	const mem = (db: ReturnType<typeof freshDb>, body: string) => {
		const { id } = insertMemory(db, { ...baseMem, title: 't', body });
		return { id, body, memory_type: baseMem.memory_type, confidence: baseMem.confidence };
	};

	it('claimed: writes claims and sets the marker', async () => {
		const db = freshDb();
		const m = mem(db, 'Plain durable fact about the daemon.');
		const outcome = await settleMemoryClaims(db, m, async () => JSON.stringify([{ fact: 'The daemon owns one DB connection.' }]));
		expect(outcome).toBe('claimed');
		expect(listClaimsForMemory(db, m.id)).toHaveLength(1);
		expect(row(db, m.id).claims_extracted_at).not.toBeNull();
		db.close();
	});

	it('retry: an empty backend answer leaves no marker and the memory live', async () => {
		const db = freshDb();
		const m = mem(db, 'Plain durable fact about the daemon.');
		const outcome = await settleMemoryClaims(db, m, async () => '');
		expect(outcome).toBe('retry');
		expect(row(db, m.id)).toEqual({ review_status: 'approved', claims_extracted_at: null });
		db.close();
	});

	it.each([
		['unparseable', async () => 'sorry, I cannot do that'],
		['empty array', async () => '[]'],
	])('removed: %s answer rejects the memory and leaves no marker', async (_name, callFn) => {
		const db = freshDb();
		const m = mem(db, 'Plain durable fact about the daemon.');
		const outcome = await settleMemoryClaims(db, m, callFn);
		expect(outcome).toBe('removed');
		expect(row(db, m.id)).toEqual({ review_status: 'rejected', claims_extracted_at: null });
		expect(listClaimsForMemory(db, m.id)).toHaveLength(0);
		db.close();
	});

	it('claimed: a model that never covers the identifiers still ends with claims, not a removal', async () => {
		const db = freshDb();
		const m = mem(db, 'MERGE_COVERAGE_FLOOR lives in src/core/distill.ts');
		const outcome = await settleMemoryClaims(db, m, async () => JSON.stringify([{ fact: 'A generic fact.' }]));
		expect(outcome).toBe('claimed');
		expect(row(db, m.id).review_status).toBe('approved');
		expect(listClaimsForMemory(db, m.id).length).toBeGreaterThanOrEqual(2);
		db.close();
	});
});
