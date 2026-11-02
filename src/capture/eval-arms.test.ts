import { describe, expect, it } from 'vitest';
import { blind, parsePass2Verdicts, unblind } from './eval-arms.js';

describe('parsePass2Verdicts', () => {
	it('accepts a complete answer, including fenced output', () => {
		const raw = '```json\n[{"id":1,"verdict":"keep","reason":"ok"},{"id":2,"verdict":"discard","reason":"derivable"}]\n```';
		const r = parsePass2Verdicts(raw, 2);
		expect(r.ok).toBe(true);
		expect(r.verdicts.map((v) => v.verdict)).toEqual(['keep', 'discard']);
	});

	it('treats a missing id as a parse failure, never as keep', () => {
		const r = parsePass2Verdicts('[{"id":1,"verdict":"keep","reason":"ok"}]', 2);
		expect(r.ok).toBe(false);
		expect(r.verdicts).toHaveLength(1);
	});

	it('drops unknown ids, duplicates and invalid verdicts', () => {
		const raw = '[{"id":1,"verdict":"keep","reason":"ok"},{"id":1,"verdict":"discard","reason":"narration"},{"id":9,"verdict":"keep","reason":"ok"},{"id":2,"verdict":"maybe","reason":"ok"},{"id":2,"verdict":"discard","reason":"duplicate"}]';
		const r = parsePass2Verdicts(raw, 2);
		expect(r.ok).toBe(true);
		expect(r.dropped).toBe(3);
		expect(r.verdicts).toEqual([
			{ id: 1, verdict: 'keep', reason: 'ok' },
			{ id: 2, verdict: 'discard', reason: 'duplicate' },
		]);
	});

	it('rejects non-JSON and non-array output but accepts an empty list for zero candidates', () => {
		expect(parsePass2Verdicts('I would keep both.', 2).ok).toBe(false);
		expect(parsePass2Verdicts('{"id":1}', 1).ok).toBe(false);
		expect(parsePass2Verdicts('anything', 0).ok).toBe(true);
	});

	it('maps an unknown reason code to a safe default', () => {
		const r = parsePass2Verdicts('[{"id":1,"verdict":"discard","reason":"boring"},{"id":2,"verdict":"keep","reason":"great"}]', 2);
		expect(r.verdicts.map((v) => v.reason)).toEqual(['no_trigger', 'ok']);
	});
});

describe('blind / unblind', () => {
	const items = ['a', 'b', 'c', 'd', 'e', 'f'];

	it('round-trips every blinded id back to its original item', () => {
		const { entries, key } = blind(items, 42);
		expect(entries).toHaveLength(items.length);
		for (const e of entries) expect(unblind(items, key, e.bid)).toBe(e.item);
		expect(entries.map((e) => e.item).sort()).toEqual(items);
	});

	it('is deterministic per seed and differs across seeds', () => {
		const a = blind(items, 7).entries.map((e) => e.item).join('');
		expect(blind(items, 7).entries.map((e) => e.item).join('')).toBe(a);
		const others = [1, 2, 3, 4, 5].map((s) => blind(items, s).entries.map((e) => e.item).join(''));
		expect(others.some((o) => o !== a)).toBe(true);
	});

	it('returns undefined for an unknown id', () => {
		expect(unblind(items, blind(items, 1).key, 'm999')).toBeUndefined();
	});
});
