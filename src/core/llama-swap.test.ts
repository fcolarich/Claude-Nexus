import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';

const spawn = vi.hoisted(() => vi.fn());
vi.mock('child_process', () => ({ spawn }));
vi.mock('./config.js', () => ({
	getNexusConfig: () => ({
		embedding: { endpoint: 'http://127.0.0.1:1/v1/embeddings' },
		llamaSwap: { executablePath: 'x', configPath: 'x' },
	}),
}));

describe('ensureLlamaSwapReady after a failure', () => {
	const originalFetch = global.fetch;
	let ensure: typeof import('./llama-swap.js').ensureLlamaSwapReady;

	beforeEach(async () => {
		vi.useFakeTimers();
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		vi.resetModules();
		ensure = (await import('./llama-swap.js')).ensureLlamaSwapReady;
		spawn.mockReset().mockImplementation(() => {
			const proc = Object.assign(new EventEmitter(), { unref: () => {} });
			queueMicrotask(() => proc.emit('error', new Error('spawn x ENOENT')));
			return proc;
		});
		global.fetch = vi.fn().mockRejectedValue(new Error('ECONNREFUSED')) as unknown as typeof fetch;
	});
	afterEach(() => {
		global.fetch = originalFetch;
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it('stops waiting when the program cannot be started, and says why', async () => {
		const result = ensure('m', async () => true);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(await result).toBe(false);
		expect(vi.mocked(console.warn).mock.calls[0][0]).toContain('spawn x ENOENT');
	});

	it('remembers the failure for five minutes, then tries again', async () => {
		const first = ensure('m', async () => true);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(await first).toBe(false);

		global.fetch = vi.fn().mockResolvedValue({ ok: true }) as unknown as typeof fetch;
		await vi.advanceTimersByTimeAsync(4 * 60_000);
		expect(await ensure('m', async () => true)).toBe(false);
		expect(spawn).toHaveBeenCalledTimes(1);

		await vi.advanceTimersByTimeAsync(60_000);
		expect(await ensure('m', async () => true)).toBe(true);
	});
});
