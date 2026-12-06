import { describe, it, expect } from 'vitest';
// @ts-expect-error plain .mjs script without types
import { cohenKappa, accuracy, confusion, auroc, ece, parseMarks } from '../scripts/judge-calibration.mjs';

describe('judge calibration math', () => {
	it('kappa is 1 for perfect agreement and 0 for chance-level', () => {
		expect(cohenKappa([[1, 1], [0, 0], [1, 1], [0, 0]])).toBeCloseTo(1);
		expect(cohenKappa([[1, 1], [1, 0], [0, 1], [0, 0]])).toBeCloseTo(0);
		expect(cohenKappa([[1, 0], [0, 1], [1, 0], [0, 1]])).toBeCloseTo(-1);
	});

	it('kappa matches a hand-computed value', () => {
		// tp=20 fp=5 fn=10 tn=15 -> po=.7, pe=(30*25+20*25)/2500=.5 -> .4
		const pairs = [
			...Array(20).fill([1, 1]), ...Array(5).fill([0, 1]),
			...Array(10).fill([1, 0]), ...Array(15).fill([0, 0]),
		];
		expect(confusion(pairs)).toEqual({ tp: 20, fp: 5, fn: 10, tn: 15 });
		expect(accuracy(pairs)).toBeCloseTo(0.7);
		expect(cohenKappa(pairs)).toBeCloseTo(0.4);
	});

	it('auroc handles perfect, inverted and tied scores', () => {
		expect(auroc([0.9, 0.8, 0.2, 0.1], [1, 1, 0, 0])).toBe(1);
		expect(auroc([0.1, 0.2, 0.8, 0.9], [1, 1, 0, 0])).toBe(0);
		expect(auroc([0.5, 0.5, 0.5, 0.5], [1, 1, 0, 0])).toBe(0.5);
		expect(auroc([0.5, 0.6], [1, 1])).toBeNaN();
	});

	it('ece is 0 when calibrated and large when confidently wrong', () => {
		expect(ece([1, 1, 0, 0], [1, 1, 0, 0])).toBe(0);
		expect(ece([0.95, 0.95], [0, 0])).toBeCloseTo(0.95);
	});

	it('parseMarks reads helped/not/?/blank per item', () => {
		const md = '### j001  (p)\nx\nmark: helped\n\n### j002  (p)\nmark: Not\n### j003\nmark: ?\n### j004\nmark: \n';
		const m = parseMarks(md);
		expect([...m.entries()]).toEqual([['j001', 'helped'], ['j002', 'not'], ['j003', '?'], ['j004', '']]);
	});
});
