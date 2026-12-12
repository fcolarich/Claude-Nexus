/**
 * End-to-end parity check: spawns the real dist/mcp/server.js child process
 * twice against the same seeded DB — once with a live daemon reachable
 * (proxy mode), once with none (degraded mode) — and asserts each tool's
 * JSON-RPC response text is byte-identical between the two. This is the
 * actual black-box contract the design relies on: daemon-server.ts and
 * mcp/server.ts's degraded branch are two hand-duplicated copies of the
 * same rendering logic for most tools (only search/crossref
 * share code via core/*+format.ts), so only a real end-to-end run can catch
 * drift between them.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { initializeSchema } from './core/database.js';
import { insertMemory } from './core/memories.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const distMcpServer = join(__dirname, '..', 'dist', 'mcp', 'server.js');
const distDaemonServer = join(__dirname, '..', 'dist', 'daemon-server.js');

const shouldRun = existsSync(distMcpServer) && existsSync(distDaemonServer);
const describeMaybe = shouldRun ? describe : describe.skip;

let homeDir: string;
let daemonChild: ChildProcess | undefined;
let testPort: number;

function seedDb(dbPath: string): void {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  initializeSchema(db);
  insertMemory(db, {
    title: 'Parity fixture memory',
    body: 'A deterministic memory used only by daemon-contract-parity.test.ts.',
    memory_type: 'insight',
    scope: 'global',
    project: null,
    confidence: 0.9,
    decay_class: 'implementation',
    review_status: 'approved',
    source_session_id: null,
    discovered_from: null,
    tags: ['parity-fixture'],
    promotion_target: 'none',
    load_at_init: false,
  });
  // A mangled-cwd project row so resolveProjectFromCwd's skeleton-match
  // fallback (project-root.ts:79-93) has something real to exercise.
  db.prepare(
    `INSERT INTO sessions (session_id, project, status, jsonl_path) VALUES (?, ?, ?, ?)`
  ).run('parity-fixture-session', 'C--Voodoo-Paper2', 'idle', '/dev/null');
  // No vector row: the vec lane stays empty whether or not llama-swap is up, so both modes rank identically.
  const digest = 'Added the parity fixture digest for session search.';
  db.prepare(`UPDATE sessions SET digest = ?, last_active = '2026-11-30T00:00:00Z' WHERE session_id = 'parity-fixture-session'`).run(digest);
  db.prepare(`INSERT INTO session_digest_fts (session_id, project, digest) VALUES (?, ?, ?)`).run('parity-fixture-session', 'C--Voodoo-Paper2', digest);
  db.close();
}

/** Spawns dist/mcp/server.js, sends one JSON-RPC tools/call, returns its response text. */
function callTool(env: NodeJS.ProcessEnv, name: string, args: Record<string, unknown>): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [distMcpServer], { stdio: ['pipe', 'pipe', 'pipe'], env });
    let buf = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error(`timeout calling ${name}`)); }, 15_000);

    child.stdout.on('data', (d: Buffer) => {
      buf += d.toString();
      const lines = buf.split('\n').filter(Boolean);
      for (const line of lines) {
        try {
          const msg = JSON.parse(line);
          if (msg.id === 2 && msg.result) {
            clearTimeout(timer);
            child.kill();
            resolve(msg.result.content?.[0]?.text ?? JSON.stringify(msg.result));
            return;
          }
        } catch { /* partial line, keep buffering */ }
      }
    });
    child.on('error', reject);

    child.stdin.write(JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'parity-test', version: '1' } },
    }) + '\n');
    setTimeout(() => {
      child.stdin.write(JSON.stringify({
        jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args },
      }) + '\n');
    }, 300);
  });
}

beforeAll(async () => {
  homeDir = mkdtempSync(join(tmpdir(), 'nexus-parity-test-'));
  const dbPath = join(homeDir, '.claude', 'memories', 'nexus.db');
  seedDb(dbPath);

  // 30000-39999 (testPort and testPort + 1): disjoint from the 40000-49999 range
  // daemon-autostart and daemon-client tests use, so concurrent workers never
  // reach each other's daemons.
  testPort = 30000 + (process.pid % 5000) * 2;
  const daemonEnv = { ...process.env, USERPROFILE: homeDir, HOME: homeDir, NEXUS_DAEMON_PORT: String(testPort) };
  daemonChild = spawn(process.execPath, [distDaemonServer], { stdio: 'ignore', env: daemonEnv });

  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${testPort}/health`, { signal: AbortSignal.timeout(500) });
      if (res.ok) return;
    } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error('parity-test daemon did not become healthy in time');
}, 20_000);

afterAll(async () => {
  if (daemonChild && !daemonChild.killed) {
    const exited = new Promise<void>(resolve => daemonChild!.once('exit', () => resolve()));
    daemonChild.kill();
    await Promise.race([exited, new Promise(r => setTimeout(r, 3000))]);
  }
  // Belt-and-suspenders retry — spawned child processes (the daemon and any
  // degraded-mode mcp/server.js instances) can briefly hold their DB file
  // (or even the directory itself, via daemon.log's fs.openSync append
  // handle) open on Windows after exiting, worse under full-suite
  // concurrency where process teardown is slower.
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      rmSync(homeDir, { recursive: true, force: true });
      return;
    } catch (err) {
      if (attempt === 9) throw err;
      await new Promise(r => setTimeout(r, 500));
    }
  }
});

// Each test spawns two node children; the first also pays their cold start.
// Measured 1.6-2.3s idle and up to 4.99s under concurrent suites, against
// vitest's 5s default (BUG-20261207035119-52). Above callTool's own 15s so its
// named timeout error surfaces instead of a generic one.
describeMaybe('daemon-contract-parity', { timeout: 30_000 }, () => {
  const proxyEnv = () => ({ ...process.env, USERPROFILE: homeDir, HOME: homeDir });
  // NEXUS_DAEMON_AUTOSPAWN=0 keeps this genuinely degraded — without it the
  // client would transparently spawn its own daemon on first use and the
  // "degraded" run would silently become a second proxy run instead.
  // NEXUS_DAEMON_PORT is pinned as well: without it this env resolves to the
  // real default port, so any daemon it does spawn squats the port a
  // production session expects — serving this test's temp DB.
  const degradedEnv = () => ({
    ...process.env, USERPROFILE: join(homeDir, 'no-daemon-here'), HOME: join(homeDir, 'no-daemon-here'),
    NEXUS_DAEMON_AUTOSPAWN: '0', NEXUS_DAEMON_PORT: String(testPort + 1),
  });

  it('nexus_stats is byte-identical between proxy and degraded mode', async () => {
    // Degraded mode needs its OWN seeded DB at a different home, since no
    // daemon is reachable there and it must open its own connection.
    const degradedHome = join(homeDir, 'no-daemon-here');
    seedDb(join(degradedHome, '.claude', 'memories', 'nexus.db'));

    const [proxyText, degradedText] = await Promise.all([
      callTool(proxyEnv(), 'nexus_stats', {}),
      callTool(degradedEnv(), 'nexus_stats', {}),
    ]);
    expect(proxyText).toBe(degradedText);
  });

  it('nexus_sessions is byte-identical between proxy and degraded mode', async () => {
    const [proxyText, degradedText] = await Promise.all([
      callTool(proxyEnv(), 'nexus_sessions', {}),
      callTool(degradedEnv(), 'nexus_sessions', {}),
    ]);
    expect(proxyText).toBe(degradedText);
  });

  it('nexus_sessions query mode is byte-identical between proxy and degraded mode', async () => {
    const args = { query: 'parity fixture digest' };
    const [proxyText, degradedText] = await Promise.all([
      callTool(proxyEnv(), 'nexus_sessions', args),
      callTool(degradedEnv(), 'nexus_sessions', args),
    ]);
    expect(proxyText).toContain('session_id: parity-fixture-session');
    expect(proxyText).toBe(degradedText);
  });

  it('nexus_project resolves a mangled cwd via the skeleton-match fallback identically in both modes', async () => {
    // "C:VoodooPaper2" collapses to the same alphanumeric skeleton as the
    // seeded "C--Voodoo-Paper2" project (project-root.ts's fuzzy-recovery
    // branch) — exercises the exact path the design review flagged as
    // needing parity coverage.
    const args = { cwd: 'C:VoodooPaper2' };
    const [proxyText, degradedText] = await Promise.all([
      callTool(proxyEnv(), 'nexus_project', args),
      callTool(degradedEnv(), 'nexus_project', args),
    ]);
    expect(proxyText).toBe(degradedText);
  });

  it('nexus_search (shared core/crossref.ts+format.ts path) is byte-identical', async () => {
    const args = { query: 'parity fixture' };
    const [proxyText, degradedText] = await Promise.all([
      callTool(proxyEnv(), 'nexus_search', args),
      callTool(degradedEnv(), 'nexus_search', args),
    ]);
    expect(proxyText).toBe(degradedText);
  });
});
