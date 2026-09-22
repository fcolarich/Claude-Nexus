/**
 * Cross-process lock guarding initializeSchema() migrations. More than one
 * process (web/server.ts, daemon-server.ts, degraded-mode mcp/server.ts,
 * nightly sweep scripts) can call initializeSchema() concurrently; some
 * migrations run unwrapped multi-statement DDL (e.g. DROP TABLE + CREATE),
 * so two processes racing through the check-then-run loop can crash the
 * loser or corrupt a mid-migration table. This serializes them.
 *
 * Stale-lock handling: Claude Code hard-kills MCP child processes on exit,
 * so a lock left behind by a dead holder must not wedge every later process.
 * The holder heartbeats the lock file's mtime while it runs; a lock is
 * considered stale if its mtime is older than STALE_AFTER_MS, independent of
 * whether the recorded PID looks alive (Windows recycles PIDs aggressively,
 * so PID-liveness alone is not trustworthy — heartbeat freshness is the
 * primary signal, PID-liveness is a secondary hint only).
 */
import { existsSync, writeFileSync, unlinkSync, readFileSync, statSync, utimesSync } from 'fs';
const STALE_AFTER_MS = 30_000;
const HEARTBEAT_MS = 5_000;
const ACQUIRE_POLL_MS = 100;
const ACQUIRE_TIMEOUT_MS = 15_000;
/**
 * Windows-safe liveness probe. EPERM means the process exists but access is
 * denied (e.g. different integrity level) — must be treated as ALIVE, not
 * dead. Only ESRCH (or any other throw) means the process is actually gone.
 */
function isPidAlive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (err) {
        const code = err.code;
        if (code === 'EPERM')
            return true;
        return false;
    }
}
export function isLockStale(lockPath) {
    if (!existsSync(lockPath))
        return true;
    try {
        const stat = statSync(lockPath);
        if (Date.now() - stat.mtimeMs > STALE_AFTER_MS)
            return true;
        const record = JSON.parse(readFileSync(lockPath, 'utf-8'));
        return !isPidAlive(record.pid);
    }
    catch {
        return true; // unreadable/corrupt lock file — treat as stale
    }
}
function tryAcquire(lockPath) {
    if (existsSync(lockPath) && !isLockStale(lockPath))
        return false;
    try {
        writeFileSync(lockPath, JSON.stringify({ pid: process.pid }), { flag: 'w' });
        return true;
    }
    catch {
        return false;
    }
}
/**
 * Runs fn() while holding an exclusive cross-process lock at lockPath.
 * Heartbeats the lock's mtime every HEARTBEAT_MS while fn() runs so a long
 * migration isn't mistaken for a dead holder by another process's staleness
 * check. Removes the lock file when fn() settles (success or throw).
 */
export async function withSchemaLock(lockPath, fn) {
    const deadline = Date.now() + ACQUIRE_TIMEOUT_MS;
    while (!tryAcquire(lockPath)) {
        if (Date.now() > deadline) {
            throw new Error(`schema lock timeout: ${lockPath} held by a live process`);
        }
        await new Promise(r => setTimeout(r, ACQUIRE_POLL_MS));
    }
    const heartbeat = setInterval(() => {
        try {
            const now = Date.now() / 1000;
            utimesSync(lockPath, now, now);
        }
        catch {
            // lock file gone — fn() will surface any real downstream error
        }
    }, HEARTBEAT_MS);
    heartbeat.unref?.();
    try {
        return await fn();
    }
    finally {
        clearInterval(heartbeat);
        try {
            unlinkSync(lockPath);
        }
        catch { /* already gone */ }
    }
}
//# sourceMappingURL=schema-lock.js.map