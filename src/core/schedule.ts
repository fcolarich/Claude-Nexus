/**
 * Due-check for the daemon's scheduled consolidate. Retirement, contradiction
 * resolution and governance otherwise only run when someone calls nexus_consolidate.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

export const DEFAULT_CONSOLIDATE_STATE = join(homedir(), '.claude', 'memories', 'consolidate-last.json');

export function consolidateDue(statePath: string, everyHours: number, now = Date.now()): boolean {
	if (everyHours <= 0) return false;
	let last: number;
	try {
		last = Date.parse((JSON.parse(readFileSync(statePath, 'utf-8')) as { startedAt?: string }).startedAt ?? '');
	} catch {
		return true;
	}
	if (Number.isNaN(last)) return true;
	return now - last >= everyHours * 3_600_000;
}

export function markConsolidate(statePath: string, data: { startedAt: string; trigger: 'schedule' | 'manual'; result?: unknown }): void {
	try { writeFileSync(statePath, JSON.stringify(data)); } catch { /* the schedule is best-effort */ }
}
