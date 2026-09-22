import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';
import { getNexusConfig } from './core/config.js';
import { ensureDaemonReady, __resetDeadCooldownForTests } from './daemon-client.js';
import { readToken } from './daemon-auth.js';
const __dirname = dirname(fileURLToPath(import.meta.url));
const distEntry = join(__dirname, '..', 'dist', 'daemon-server.js');
let homeDir;
let originalUserProfile;
let originalHome;
let originalDaemonPort;
let cfg;
let testPort;
beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), 'nexus-autostart-test-'));
    originalUserProfile = process.env.USERPROFILE;
    originalHome = process.env.HOME;
    originalDaemonPort = process.env.NEXUS_DAEMON_PORT;
    process.env.USERPROFILE = homeDir;
    process.env.HOME = homeDir;
    // ensureDaemonReady precomputes the target port from cfg.daemon.port
    // BEFORE spawning and never re-reads daemon.json's actual bound port
    // during polling (correct for production's fixed configured port — it
    // never changes). A test must therefore pick one specific port and tell
    // BOTH sides the same number: cfg.daemon.port (below, for the polling
    // client) and NEXUS_DAEMON_PORT (for the spawned child, since main()
    // calls startDaemon() with no overrides) — an ephemeral 0 would desync
    // the two.
    testPort = 40000 + (process.pid % 10000);
    process.env.NEXUS_DAEMON_PORT = String(testPort);
    cfg = getNexusConfig();
    __resetDeadCooldownForTests();
});
afterEach(async () => {
    process.env.USERPROFILE = originalUserProfile;
    process.env.HOME = originalHome;
    process.env.NEXUS_DAEMON_PORT = originalDaemonPort;
    // Belt-and-suspenders on top of the in-test wait-for-shutdown loop above —
    // Windows can hold the DB file open for a few ms after the process's
    // socket closes, so a bare rmSync can still race an ENOTEMPTY/EBUSY.
    for (let attempt = 0; attempt < 5; attempt++) {
        try {
            rmSync(homeDir, { recursive: true, force: true });
            return;
        }
        catch (err) {
            if (attempt === 4)
                throw err;
            await new Promise(r => setTimeout(r, 200));
        }
    }
});
describe('daemon-autostart', () => {
    it('a real spawned daemon answers /health within startup_timeout_ms', async () => {
        if (!existsSync(distEntry)) {
            // Matches uber-db's documented behavior — skip gracefully when dist/
            // hasn't been built yet rather than failing on an environment issue.
            console.warn(`[daemon-autostart.test] skipping — ${distEntry} not built (run npm run build)`);
            return;
        }
        const fastCfg = {
            ...cfg,
            daemon: { ...cfg.daemon, port: testPort, startup_timeout_ms: 15_000, poll_interval_ms: 200 },
        };
        const client = await ensureDaemonReady(fastCfg, { autoSpawn: true });
        expect(client).not.toBeNull();
        if (client) {
            const health = await client.health();
            expect(health.ok).toBe(true);
            await client.health(); // second call reuses the same live daemon, no re-spawn
            // Clean up — this test spawns a real detached process; it must not be
            // left running (or still holding the DB file open) after the test
            // exits, since afterEach's rmSync would otherwise race the async
            // gracefulStop() that /shutdown only triggers, not waits for.
            const token = readToken(join(homeDir, '.claude', 'memories')) ?? '';
            await fetch(`http://127.0.0.1:${health.port}/shutdown`, {
                method: 'POST',
                headers: { 'X-Nexus-Token': token },
            }).catch(() => { });
            const deadline = Date.now() + 5_000;
            while (Date.now() < deadline) {
                try {
                    await fetch(`http://127.0.0.1:${health.port}/health`, { signal: AbortSignal.timeout(300) });
                    await new Promise(r => setTimeout(r, 100));
                }
                catch {
                    break; // connection refused — process is down, DB file released
                }
            }
        }
    }, 20_000);
});
//# sourceMappingURL=daemon-autostart.test.js.map