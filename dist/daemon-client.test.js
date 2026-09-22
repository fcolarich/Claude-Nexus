import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as http from 'node:http';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { getNexusConfig } from './core/config.js';
import { ensureDaemonReady, __resetDeadCooldownForTests } from './daemon-client.js';
import { ensureToken } from './daemon-auth.js';
import { DAEMON_PROTOCOL_VERSION, ROUTES } from './daemon-protocol.js';
let homeDir;
let originalUserProfile;
let originalHome;
let cfg;
beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), 'nexus-client-test-'));
    originalUserProfile = process.env.USERPROFILE;
    originalHome = process.env.HOME;
    process.env.USERPROFILE = homeDir;
    process.env.HOME = homeDir;
    cfg = getNexusConfig();
    __resetDeadCooldownForTests();
});
afterEach(() => {
    process.env.USERPROFILE = originalUserProfile;
    process.env.HOME = originalHome;
    rmSync(homeDir, { recursive: true, force: true });
});
function nexusMemDir() {
    return join(homeDir, '.claude', 'memories');
}
describe('ensureDaemonReady', () => {
    it('returns null (not throw) when nothing is listening and autoSpawn is false', async () => {
        // Isolated port — a real daemon may legitimately already be running on
        // the configured default port on this machine.
        const isolatedCfg = { ...cfg, daemon: { ...cfg.daemon, port: 40000 + (process.pid % 10000) } };
        const client = await ensureDaemonReady(isolatedCfg, { autoSpawn: false });
        expect(client).toBeNull();
    });
    it('spawns via an injected spawnFn with an env containing only allowlisted keys', async () => {
        process.env.SOME_UNRELATED_SECRET = 'should-not-leak';
        const spawnFn = vi.fn(() => ({ on: vi.fn(), unref: vi.fn() }));
        // autoSpawn:true but no daemon ever comes up (spawnFn is a no-op stub) —
        // ensureDaemonReady will poll until startup_timeout_ms then give up and
        // return null. Use a short timeout override via cfg mutation for speed.
        // Also isolate the port — a real daemon may legitimately already be
        // running on the configured default port on this machine (that's the
        // whole point of the feature), which would make ensureDaemonReady find
        // it and skip spawning, failing this test for a reason unrelated to
        // what it's checking.
        const fastCfg = {
            ...cfg,
            daemon: { ...cfg.daemon, port: 40000 + (process.pid % 10000), startup_timeout_ms: 300, poll_interval_ms: 50 },
        };
        await ensureDaemonReady(fastCfg, { spawnFn: spawnFn, autoSpawn: true });
        expect(spawnFn).toHaveBeenCalledTimes(1);
        const [, , options] = spawnFn.mock.calls[0];
        expect(options.env.SOME_UNRELATED_SECRET).toBeUndefined();
        expect('PATH' in options.env || 'Path' in options.env).toBe(true);
        delete process.env.SOME_UNRELATED_SECRET;
    }, 10_000);
    it('shuts down a protocol-version-mismatched daemon before treating it as unavailable', async () => {
        const token = ensureToken(nexusMemDir());
        let shutdownCalled = false;
        const server = http.createServer((req, res) => {
            const url = new URL(req.url ?? '/', 'http://internal');
            if (url.pathname === ROUTES.health && req.method === 'GET') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    ok: true, pid: 1, protocolVersion: DAEMON_PROTOCOL_VERSION + 999, buildStamp: 'x',
                    dbPath: '', port: 0, uptimeMs: 0,
                }));
                return;
            }
            if (url.pathname === ROUTES.shutdown && req.method === 'POST') {
                shutdownCalled = true;
                res.writeHead(202, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ stopping: true }));
                return;
            }
            res.writeHead(404);
            res.end();
        });
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        const port = server.address().port;
        // Write a daemon.json record pointing at our fake server so
        // ensureDaemonReady finds it without spawning.
        const fs = await import('fs');
        fs.writeFileSync(join(nexusMemDir(), 'daemon.json'), JSON.stringify({
            pid: 1, port, host: '127.0.0.1', protocolVersion: DAEMON_PROTOCOL_VERSION + 999,
            buildStamp: 'x', startedAt: Date.now(), dbPath: '',
        }));
        const client = await ensureDaemonReady(cfg, { autoSpawn: false });
        expect(shutdownCalled).toBe(true);
        expect(client).toBeNull(); // autoSpawn:false, so after shutting down the stale daemon there's nothing to connect to
        await new Promise(resolve => server.close(() => resolve()));
        void token;
    });
});
//# sourceMappingURL=daemon-client.test.js.map