import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as http from 'node:http';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { getNexusConfig, type NexusConfig } from './core/config.js';
import { ensureDaemonReady, __resetDeadCooldownForTests } from './daemon-client.js';
import { ensureToken } from './daemon-auth.js';
import { DAEMON_PROTOCOL_VERSION, ROUTES } from './daemon-protocol.js';

let homeDir: string;
let originalUserProfile: string | undefined;
let originalHome: string | undefined;
let cfg: NexusConfig;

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

function nexusMemDir(): string {
  return join(homeDir, '.claude', 'memories');
}

describe('ensureDaemonReady', () => {
  it('returns null (not throw) when nothing is listening and autoSpawn is false', async () => {
    // Isolated port — a real daemon may legitimately already be running on
    // the configured default port on this machine.
    const isolatedCfg: NexusConfig = { ...cfg, daemon: { ...cfg.daemon, port: 40000 + (process.pid % 10000) } };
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
    const fastCfg: NexusConfig = {
      ...cfg,
      daemon: { ...cfg.daemon, port: 40000 + (process.pid % 10000), startup_timeout_ms: 300, poll_interval_ms: 50 },
    };

    await ensureDaemonReady(fastCfg, { spawnFn: spawnFn as unknown as typeof import('node:child_process').spawn, autoSpawn: true });

    expect(spawnFn).toHaveBeenCalledTimes(1);
    const [, , options] = spawnFn.mock.calls[0] as unknown as [string, string[], { env: Record<string, string | undefined> }];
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
      res.writeHead(404); res.end();
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;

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

    await new Promise<void>(resolve => server.close(() => resolve()));
    void token;
  });

  // A daemon left behind by a test run squats the default port serving a
  // temp-dir DB. Its token doesn't match, so every real call 401s and
  // silently degrades forever. The dbPath identity check is what catches it.
  async function startFakeDaemon(dbPath: string): Promise<{ port: number; close: () => Promise<void> }> {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://internal');
      if (url.pathname === ROUTES.health && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true, pid: 4242, protocolVersion: DAEMON_PROTOCOL_VERSION, buildStamp: 'x',
          dbPath, port: 0, uptimeMs: 0,
        }));
        return;
      }
      res.writeHead(404); res.end();
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    return { port, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
  }

  it('refuses a daemon serving a different database and does not spawn over it', async () => {
    const foreign = await startFakeDaemon(join(tmpdir(), 'nexus-parity-test-xxxx', '.claude', 'memories', 'nexus.db'));
    const spawnFn = vi.fn(() => ({ on: vi.fn(), unref: vi.fn() }));
    const foreignCfg: NexusConfig = { ...cfg, daemon: { ...cfg.daemon, port: foreign.port } };

    const client = await ensureDaemonReady(foreignCfg, {
      spawnFn: spawnFn as unknown as typeof import('node:child_process').spawn,
      autoSpawn: true,
    });

    expect(client).toBeNull();
    expect(spawnFn).not.toHaveBeenCalled(); // spawning would just fail to bind the squatted port
    await foreign.close();
  });

  it('accepts a daemon serving this home directory\'s database', async () => {
    const own = await startFakeDaemon(join(nexusMemDir(), 'nexus.db'));
    const ownCfg: NexusConfig = { ...cfg, daemon: { ...cfg.daemon, port: own.port } };

    const client = await ensureDaemonReady(ownCfg, { autoSpawn: false });

    expect(client).not.toBeNull();
    await own.close();
  });
});
