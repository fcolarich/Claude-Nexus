import { describe, it, expect, vi } from 'vitest';
import { runWithBusyRetry } from './db-retry.js';
describe('runWithBusyRetry', () => {
    it('returns the result on first success', () => {
        const fn = vi.fn(() => 42);
        expect(runWithBusyRetry(fn)).toBe(42);
        expect(fn).toHaveBeenCalledTimes(1);
    });
    it('retries on SQLITE_BUSY then succeeds', () => {
        let calls = 0;
        const fn = vi.fn(() => {
            calls++;
            if (calls === 1) {
                const e = new Error('busy');
                e.code = 'SQLITE_BUSY';
                throw e;
            }
            return 'ok';
        });
        expect(runWithBusyRetry(fn, { retries: 2, delayMs: 1 })).toBe('ok');
        expect(fn).toHaveBeenCalledTimes(2);
    });
    it('rethrows non-SQLITE_BUSY errors immediately, no retry', () => {
        const fn = vi.fn(() => { throw new Error('other'); });
        expect(() => runWithBusyRetry(fn)).toThrow('other');
        expect(fn).toHaveBeenCalledTimes(1);
    });
    it('rethrows after exhausting retries', () => {
        const fn = vi.fn(() => {
            const e = new Error('busy');
            e.code = 'SQLITE_BUSY';
            throw e;
        });
        expect(() => runWithBusyRetry(fn, { retries: 2, delayMs: 1 })).toThrow('busy');
        expect(fn).toHaveBeenCalledTimes(3); // initial + 2 retries
    });
});
//# sourceMappingURL=db-retry.test.js.map