import { describe, it, expect } from 'vitest';
import { diversify, laneWeights, renderFull } from './recall.js';
import { rrfFuse, RRF_K } from './rrf.js';
import type { Memory } from './types.js';

const mem = (id: string, extra: Partial<Memory> = {}) =>
	({ id, title: 'T', body: 'b', memory_type: 'insight', scope: 'project', created_at: 'bad', ...extra }) as unknown as Memory;
const vec = (...v: number[]) => new Float32Array(v);

describe('diversify', () => {
	const cands = [{ m: mem('a') }, { m: mem('b') }, { m: mem('c') }];

	it('skips a candidate too close to a selected one', () => {
		const vecs = new Map([['a', vec(1, 0)], ['b', vec(0.95, Math.sqrt(1 - 0.9025))], ['c', vec(0, 1)]]);
		expect(diversify(cands, vecs, 0.88, 3).map(c => c.m.id)).toEqual(['a', 'c']);
	});

	it('never skips a candidate without a vector (FTS-only)', () => {
		const vecs = new Map([['a', vec(1, 0)], ['c', vec(1, 0)]]);
		// b has no vector so it stays; c duplicates a and is dropped
		expect(diversify(cands, vecs, 0.88, 3).map(c => c.m.id)).toEqual(['a', 'b']);
	});

	it('stops at n', () => {
		expect(diversify(cands, new Map(), 0.88, 2).map(c => c.m.id)).toEqual(['a', 'b']);
	});
});

describe('rrfFuse weights', () => {
	it('scales each list contribution', () => {
		const r = rrfFuse([[1], [2]], RRF_K, [1, 2]);
		expect(r[0].id).toBe(2);
		expect(r[0].score).toBeCloseTo(2 / 61);
	});
	it('missing weights default to 1', () => {
		expect(rrfFuse([[1], [2]], RRF_K, [2])[1].score).toBeCloseTo(1 / 61);
	});
});

describe('laneWeights', () => {
	it('identifier-bearing queries favour FTS and trigram', () => {
		expect(laneWeights('why does recall_events miss rows in src/core/recall.ts')).toEqual([1.5, 1, 1.5]);
	});
	it('plain prose favours the vector lane', () => {
		expect(laneWeights('how do we decide what to inject at session start')).toEqual([1, 1.5, 1]);
	});
});

describe('renderFull failure marker', () => {
	it('prefixes failure memories', () => {
		expect(renderFull(mem('f', { memory_type: 'failure' }))).toBe('## [already tried — failed] [failure] T\nb\n');
	});
	it('leaves other types unchanged', () => {
		expect(renderFull(mem('i'))).toBe('## [insight] T\nb\n');
	});
});
