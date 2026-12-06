import { vi, describe, it, expect, beforeEach } from 'vitest';

// We reset modules between cases so the module-level `cached` var is cleared
// and vi.doMock can inject a fresh fs stub before each dynamic import.

describe('getNexusConfig — reranker.enabled default (SC-6)', () => {
	beforeEach(() => {
		vi.resetModules();
	});

	it('Case A: reranker.enabled === true when yaml omits the reranker key', async () => {
		// Simulate a yaml that has only embedding config — no reranker section.
		// loaded.reranker is undefined, so the merge falls back entirely to DEFAULTS.reranker.
		vi.doMock('fs', () => ({
			existsSync: vi.fn().mockReturnValue(true),
			readFileSync: vi.fn().mockReturnValue('embedding:\n  model: test-model\n'),
		}));
		const { getNexusConfig } = await import('./config.js');
		expect(getNexusConfig().reranker.enabled).toBe(true);
	});

	it('Case B: explicit reranker.enabled: false in yaml overrides the true default', async () => {
		// Simulate a yaml that explicitly opts out of the reranker.
		// The spread { ...DEFAULTS.reranker, ...loaded.reranker } must let this win.
		vi.doMock('fs', () => ({
			existsSync: vi.fn().mockReturnValue(true),
			readFileSync: vi.fn().mockReturnValue('reranker:\n  enabled: false\n'),
		}));
		const { getNexusConfig } = await import('./config.js');
		expect(getNexusConfig().reranker.enabled).toBe(false);
	});
});

describe('getNexusConfig — reranker endpoint', () => {
	beforeEach(() => {
		vi.resetModules();
	});

	it('derives the endpoint from reranker.model when the yaml gives none', async () => {
		vi.doMock('fs', () => ({
			existsSync: vi.fn().mockReturnValue(true),
			readFileSync: vi.fn().mockReturnValue('reranker:\n  model: qwen3-reranker-0.6b\n'),
		}));
		const { getNexusConfig } = await import('./config.js');
		expect(getNexusConfig().reranker.endpoint).toMatch(/\/upstream\/qwen3-reranker-0\.6b\/rerank$/);
	});
});

describe('getNexusConfig - recall defaults', () => {
	beforeEach(() => {
		vi.resetModules();
	});

	it('defaults min_score 0.2 and the prompt size budgets when yaml omits recall', async () => {
		vi.doMock('fs', () => ({
			existsSync: vi.fn().mockReturnValue(true),
			readFileSync: vi.fn().mockReturnValue('embedding:\n  model: test-model\n'),
		}));
		const { getNexusConfig } = await import('./config.js');
		const r = getNexusConfig().recall;
		expect(r.min_score).toBe(0.2);
		expect(r.prompt_max_chars).toBe(3000);
		expect(r.prompt_max_chars_per_memory).toBe(1500);
	});
});

describe('getNexusConfig â€” embedding.query_prefix', () => {
	beforeEach(() => {
		vi.resetModules();
	});

	it('defaults to empty when yaml omits it', async () => {
		vi.doMock('fs', () => ({
			existsSync: vi.fn().mockReturnValue(true),
			readFileSync: vi.fn().mockReturnValue('embedding:\n  model: test-model\n'),
		}));
		const { getNexusConfig } = await import('./config.js');
		expect(getNexusConfig().embedding.query_prefix).toBe('');
	});

	it('reads the yaml value', async () => {
		vi.doMock('fs', () => ({
			existsSync: vi.fn().mockReturnValue(true),
			readFileSync: vi.fn().mockReturnValue('embedding:\n  query_prefix: "P: "\n'),
		}));
		const { getNexusConfig } = await import('./config.js');
		expect(getNexusConfig().embedding.query_prefix).toBe('P: ');
	});
});
