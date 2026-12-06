import { describe, it, expect } from 'vitest';
import {
	KINDS, ROUTE_KINDS, MEMORY_KINDS, DECISION_ORDER, inboxFolder, validPair, isRouteKind,
	renderPromptSection, renderPolicyMarkdown, NEVER_RECORD_RULE,
} from './routing-policy.js';

describe('routing-policy', () => {
	it('tells the extractor never to record the session environment, in prompt and POLICY.md', () => {
		expect(NEVER_RECORD_RULE).toContain('Never record the session\'s environment');
		expect(renderPromptSection()).toContain(NEVER_RECORD_RULE);
		expect(renderPolicyMarkdown()).toContain(NEVER_RECORD_RULE);
	});

	it('lists every kind in the prompt section and in POLICY.md', () => {
		const prompt = renderPromptSection();
		const policy = renderPolicyMarkdown();
		for (const k of KINDS) {
			expect(prompt).toContain(k.kind);
			expect(policy).toContain(k.kind);
		}
		for (const d of DECISION_ORDER) expect(policy).toContain(d);
	});

	it('shows every allowed memory_type next to its memory kind', () => {
		const prompt = renderPromptSection();
		for (const k of KINDS.filter((x) => x.class === 'memory')) {
			for (const t of k.memoryTypes ?? []) expect(prompt).toContain(t);
		}
	});

	it('gives every route kind an inbox folder and no memory kind one', () => {
		for (const k of ROUTE_KINDS) expect(inboxFolder(k, 'my-repo')).toBeTruthy();
		for (const k of MEMORY_KINDS) expect(inboxFolder(k, 'my-repo')).toBeNull();
		expect(inboxFolder('bug', 'my-repo')).toBe('my-repo/bugs');
		expect(inboxFolder('unity-knowledge', 'my-repo')).toBe('UnityKB');
	});

	it('accepts only the declared (kind, memory_type) pairs', () => {
		expect(validPair('gotcha', 'insight')).toBe(true);
		expect(validPair('gotcha', 'failure')).toBe(false);
		expect(validPair('dead-end', 'failure')).toBe(true);
		expect(validPair('preference', undefined)).toBe(false);
		expect(validPair('bug', undefined)).toBe(true);
		expect(validPair('nonsense', 'insight')).toBe(false);
		expect(isRouteKind('design')).toBe(true);
		expect(isRouteKind('gotcha')).toBe(false);
	});
});
