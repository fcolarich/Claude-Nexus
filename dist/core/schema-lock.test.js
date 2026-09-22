import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, existsSync, utimesSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { withSchemaLock, isLockStale } from './schema-lock.js';
let dir;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'nexus-lock-test-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });
describe('schema-lock', () => {
    it('runs the callback and removes the lock file after', async () => {
        const lockPath = join(dir, 'schema.lock');
        let sawLockDuringRun = false;
        await withSchemaLock(lockPath, async () => {
            sawLockDuringRun = existsSync(lockPath);
        });
        expect(sawLockDuringRun).toBe(true);
        expect(existsSync(lockPath)).toBe(false);
    });
    it('removes the lock file even when the callback throws', async () => {
        const lockPath = join(dir, 'schema.lock');
        await expect(withSchemaLock(lockPath, async () => { throw new Error('boom'); })).rejects.toThrow('boom');
        expect(existsSync(lockPath)).toBe(false);
    });
    it('treats a lock older than 30s as stale regardless of PID liveness', () => {
        const lockPath = join(dir, 'schema.lock');
        writeFileSync(lockPath, JSON.stringify({ pid: process.pid })); // our own PID — definitely alive
        const old = (Date.now() - 31_000) / 1000;
        utimesSync(lockPath, old, old);
        expect(isLockStale(lockPath)).toBe(true);
    });
    it('treats a fresh lock held by a live PID as not stale', () => {
        const lockPath = join(dir, 'schema.lock');
        writeFileSync(lockPath, JSON.stringify({ pid: process.pid }));
        expect(isLockStale(lockPath)).toBe(false);
    });
    it('treats a fresh lock with an unreadable/corrupt record as stale', () => {
        const lockPath = join(dir, 'schema.lock');
        writeFileSync(lockPath, 'not json');
        expect(isLockStale(lockPath)).toBe(true);
    });
    it('a second acquirer waits for the first to release', async () => {
        const lockPath = join(dir, 'schema.lock');
        const order = [];
        const first = withSchemaLock(lockPath, async () => {
            order.push('first-start');
            await new Promise(r => setTimeout(r, 50));
            order.push('first-end');
        });
        await new Promise(r => setTimeout(r, 5)); // let first grab the lock
        const second = withSchemaLock(lockPath, async () => { order.push('second-start'); });
        await Promise.all([first, second]);
        expect(order).toEqual(['first-start', 'first-end', 'second-start']);
    });
});
//# sourceMappingURL=schema-lock.test.js.map