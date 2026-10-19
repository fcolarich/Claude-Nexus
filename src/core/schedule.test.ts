import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { consolidateDue, markConsolidate } from './schedule.js';

describe('consolidateDue', () => {
	const dir = mkdtempSync(join(tmpdir(), 'sched-'));
	const now = Date.parse('2026-10-20T12:00:00Z');

	it('is due when the state file is missing or corrupt', () => {
		expect(consolidateDue(join(dir, 'missing.json'), 24, now)).toBe(true);
		writeFileSync(join(dir, 'bad.json'), '{not json');
		expect(consolidateDue(join(dir, 'bad.json'), 24, now)).toBe(true);
	});

	it('is due only once the interval has fully elapsed', () => {
		const p = join(dir, 'state.json');
		markConsolidate(p, { startedAt: '2026-10-19T13:00:00Z', trigger: 'schedule' });
		expect(consolidateDue(p, 24, now)).toBe(false);
		markConsolidate(p, { startedAt: '2026-10-19T12:00:00Z', trigger: 'manual' });
		expect(consolidateDue(p, 24, now)).toBe(true);
	});

	it('never runs when disabled', () => {
		expect(consolidateDue(join(dir, 'missing.json'), 0, now)).toBe(false);
	});
});
