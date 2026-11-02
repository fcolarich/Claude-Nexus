// Daemon client — guarantees the daemon exists before use (ping -> spawn ->
// poll, mirroring uber-db's ensureDaemonReady) and degrades to null (never
// throws from ensureDaemonReady) so mcp/server.ts can fall back to today's
// direct-DB behavior. Per-route calls DO throw DaemonHttpError on non-2xx —
// the thin-proxy caller in mcp/server.ts is what catches and degrades.
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { spawn as nodeSpawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { NexusConfig } from './core/config.js';
import { ensureToken, readToken } from './daemon-auth.js';
import {
  DAEMON_PROTOCOL_VERSION,
  ROUTES,
  type HealthResponse,
  type SearchRequest,
  type SearchResponse,
  type ContextRequest,
  type TextResponse,
  type RecallRequest,
  type RecallByQueryRequest,
  type RecallByQueryResponse,
  type ProjectRequest,
  type SetInitRequest,
  type SessionsRequest,
  type SearchSessionRequest,
  type DiagnosticsRequest,
  type RememberRequest,
  type RememberBatchRequest,
  type VerifyRequest,
  type FeedbackRequest,
  type DistillRequest,
  type ConsolidateResponse,
  type DistillResponse,
  type CrossrefRequest,
  type CrossrefResponse,
  type PromotionsRequest,
  type PromotionsResponse,
  type MarkPromotedRequest,
  type DaemonErrorBody,
  type DaemonErrorCode,
} from './daemon-protocol.js';

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class DaemonHttpError extends Error {
  code: DaemonErrorCode;
  status: number;
  constructor(message: string, code: DaemonErrorCode, status: number) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

// ---------------------------------------------------------------------------
// ~/.claude/memories/ discovery record — read only, never used to decide
// liveness beyond the /health round-trip itself.
// ---------------------------------------------------------------------------

function nexusDir(): string {
  return path.join(os.homedir(), '.claude', 'memories');
}

// Mirrors core/database.ts's DB_PATH. Duplicated deliberately: this module is
// loaded by the per-prompt hook, which must not pay for better-sqlite3 and
// sqlite-vec just to compare a path.
function expectedDbPath(): string {
  return path.join(nexusDir(), 'nexus.db');
}

type DaemonRecord = {
  pid: number;
  port: number;
  host: string;
  protocolVersion: number;
  buildStamp: string;
  startedAt: number;
  dbPath: string;
};

function readDaemonRecord(dir: string): DaemonRecord | null {
  try {
    const raw = fs.readFileSync(path.join(dir, 'daemon.json'), 'utf-8');
    const record = JSON.parse(raw) as Partial<DaemonRecord>;
    if (typeof record.port !== 'number' || typeof record.host !== 'string') return null;
    return record as DaemonRecord;
  } catch {
    return null;
  }
}

export { readDaemonRecord };

// ---------------------------------------------------------------------------
// Low-level node:http JSON request helper.
// ---------------------------------------------------------------------------

type JsonResult<T> = { status: number; body: T };

function httpJson<T>(
  host: string,
  port: number,
  method: string,
  urlPath: string,
  token: string | undefined,
  body: unknown,
  timeoutMs: number,
): Promise<JsonResult<T>> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) headers['X-Nexus-Token'] = token;
    if (payload) headers['Content-Length'] = Buffer.byteLength(payload).toString();

    const req = http.request(
      { host, port, method, path: urlPath, headers, timeout: timeoutMs },
      (res) => {
        let raw = '';
        res.setEncoding('utf-8');
        res.on('data', (chunk: string) => { raw += chunk; });
        res.on('end', () => {
          try {
            const parsed = raw.length > 0 ? JSON.parse(raw) : undefined;
            resolve({ status: res.statusCode ?? 0, body: parsed as T });
          } catch (err) {
            reject(err);
          }
        });
      },
    );

    req.on('timeout', () => req.destroy(new Error(`request to ${urlPath} timed out after ${timeoutMs}ms`)));
    req.on('error', reject);

    if (payload) req.write(payload);
    req.end();
  });
}

async function callJson<T>(
  cfg: NexusConfig, port: number, method: string, urlPath: string, token: string, body: unknown, retriedOn401 = false,
): Promise<T> {
  const { status, body: respBody } = await httpJson<T | DaemonErrorBody>(
    cfg.daemon.host, port, method, urlPath, token, body, cfg.daemon.request_timeout_ms,
  );

  if (status >= 200 && status < 300) return respBody as T;

  if (status === 401 && !retriedOn401) {
    const fresh = readToken(nexusDir());
    if (fresh && fresh !== token) {
      return callJson<T>(cfg, port, method, urlPath, fresh, body, true);
    }
  }

  const errBody = respBody as DaemonErrorBody | undefined;
  throw new DaemonHttpError(
    errBody?.error ?? `daemon request failed with status ${status}`,
    errBody?.code ?? 'internal',
    status,
  );
}

// ---------------------------------------------------------------------------
// health()
// ---------------------------------------------------------------------------

async function health(cfg: NexusConfig, port: number): Promise<HealthResponse> {
  const { body } = await httpJson<HealthResponse>(
    cfg.daemon.host, port, 'GET', ROUTES.health, undefined, undefined, cfg.daemon.request_timeout_ms,
  );
  return body;
}

// ---------------------------------------------------------------------------
// DaemonClient
// ---------------------------------------------------------------------------

export interface DaemonClient {
  health(): Promise<HealthResponse>;
  search(req: SearchRequest): Promise<SearchResponse>;
  context(req: ContextRequest): Promise<string>;
  recall(req: RecallRequest): Promise<string>;
  recallByQuery(req: RecallByQueryRequest): Promise<RecallByQueryResponse>;
  shared(): Promise<string>;
  setInit(req: SetInitRequest): Promise<string>;
  project(req: ProjectRequest): Promise<string>;
  sessions(req: SessionsRequest): Promise<string>;
  searchSession(req: SearchSessionRequest): Promise<string>;
  diagnostics(req: DiagnosticsRequest): Promise<string>;
  remember(req: RememberRequest): Promise<string>;
  rememberBatch(req: RememberBatchRequest): Promise<string>;
  stats(): Promise<string>;
  verify(req: VerifyRequest): Promise<string>;
  feedback(req: FeedbackRequest): Promise<string>;
  consolidate(): Promise<ConsolidateResponse>;
  distill(req: DistillRequest): Promise<DistillResponse>;
  crossref(req: CrossrefRequest): Promise<CrossrefResponse>;
  promotions(req: PromotionsRequest): Promise<PromotionsResponse>;
  markPromoted(req: MarkPromotedRequest): Promise<string>;
}

// One in-flight merge call can outlive the budget by its own 120s timeout, plus the sanitize/commit tail.
const DISTILL_TIMEOUT_SLACK_MS = 180_000;

function makeClient(cfg: NexusConfig, port: number, token: string): DaemonClient {
  const text = async (route: string, body: unknown): Promise<string> => {
    const r = await callJson<TextResponse>(cfg, port, 'POST', route, token, body);
    return r.text;
  };

  return {
    health: () => health(cfg, port),
    search: (req) => callJson<SearchResponse>(cfg, port, 'POST', ROUTES.search, token, req),
    context: (req) => text(ROUTES.context, req),
    recall: (req) => text(ROUTES.recall, req),
    recallByQuery: (req) => callJson<RecallByQueryResponse>(cfg, port, 'POST', ROUTES.recallByQuery, token, req),
    shared: () => text(ROUTES.shared, {}),
    setInit: (req) => text(ROUTES.setInit, req),
    project: (req) => text(ROUTES.project, req),
    sessions: (req) => text(ROUTES.sessions, req),
    searchSession: (req) => text(ROUTES.searchSession, req),
    diagnostics: (req) => text(ROUTES.diagnostics, req),
    remember: (req) => text(ROUTES.remember, req),
    rememberBatch: (req) => text(ROUTES.rememberBatch, req),
    stats: () => text(ROUTES.stats, {}),
    verify: (req) => text(ROUTES.verify, req),
    feedback: (req) => text(ROUTES.feedback, req),
    consolidate: () => callJson<ConsolidateResponse>(cfg, port, 'POST', ROUTES.consolidate, token, {}),
    // The daemon stops itself at distill_budget_ms; the slack lets its answer arrive before
    // this side gives up. Both must stay under the 1800s MCP tool timeout, or the caller
    // never sees this error.
    distill: (req) => callJson<DistillResponse>(
      { ...cfg, daemon: { ...cfg.daemon, request_timeout_ms: cfg.daemon.distill_budget_ms + DISTILL_TIMEOUT_SLACK_MS } },
      port, 'POST', ROUTES.distill, token, req,
    ),
    crossref: (req) => callJson<CrossrefResponse>(cfg, port, 'POST', ROUTES.crossref, token, req),
    promotions: (req) => callJson<PromotionsResponse>(cfg, port, 'POST', ROUTES.promotions, token, req),
    markPromoted: (req) => text(ROUTES.markPromoted, req),
  };
}

// ---------------------------------------------------------------------------
// Spawn env allowlist — NOT the full inherited env. The daemon needs enough
// to find llama-swap, the Python/VCC bridge, and the Agent SDK's OAuth
// credentials, but must not inherit session-specific vars indefinitely.
// ---------------------------------------------------------------------------

const SPAWN_ENV_ALLOWLIST = [
  'PATH', 'USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'SystemRoot', 'TEMP', 'TMP',
  'LLAMA_SWAP_BASE_URL', 'PYTHON_BIN', 'VCC_COMPACT_MODULES_PATH', 'NEXUS_DB', 'NEXUS_DAEMON_PORT',
  'NEXUS_MODEL', 'NEXUS_CAPTURE_MODEL',
];

function buildSpawnEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of SPAWN_ENV_ALLOWLIST) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

// ---------------------------------------------------------------------------
// ensureDaemonReady — ping -> spawn -> poll. Never throws.
// ---------------------------------------------------------------------------

export interface EnsureDaemonReadyDeps {
  spawnFn?: typeof nodeSpawn;
  autoSpawn?: boolean; // overrides cfg.daemon.auto_spawn — e.g. prompt-runner passes false
}

function daemonEntryPath(): string {
  // Production: dist/daemon-client.js -> dist/daemon-server.js (same directory).
  const here = path.dirname(fileURLToPath(import.meta.url));
  const sibling = path.join(here, 'daemon-server.js');
  if (fs.existsSync(sibling)) return sibling;

  // Dev/test: this module is running from src/ (vitest transpile, not the
  // built dist/) — walk up to find the nearest dist/daemon-server.js instead.
  let dir = here;
  for (let i = 0; i < 6; i++) {
    const candidate = path.join(dir, 'dist', 'daemon-server.js');
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  return sibling;
}

// Per-process retry breaker: once a transport-class failure marks the daemon
// dead, subsequent calls skip the connect-fail+respawn latency and go
// straight to degraded until the cooldown expires.
let deadUntil = 0;
const DEAD_COOLDOWN_MS = 45_000;

function isTransportFailure(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException)?.code;
  return code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'ETIMEDOUT' || /timed out/i.test((err as Error)?.message ?? '');
}

async function shutdownStaleDaemon(cfg: NexusConfig, port: number, token: string): Promise<void> {
  try {
    await httpJson(cfg.daemon.host, port, 'POST', ROUTES.shutdown, token, {}, 2000);
  } catch {
    // best-effort — if shutdown fails, the spawn-and-poll path below will
    // still fail to bind and the caller degrades, which is safe either way
  }
}

export async function ensureDaemonReady(cfg: NexusConfig, deps?: EnsureDaemonReadyDeps): Promise<DaemonClient | null> {
  if (Date.now() < deadUntil) return null;

  const spawnFn = deps?.spawnFn ?? nodeSpawn;
  const autoSpawn = deps?.autoSpawn ?? cfg.daemon.auto_spawn;
  const dir = nexusDir();

  const record = readDaemonRecord(dir);
  const port = record?.port ?? cfg.daemon.port;

  async function tryConnect(): Promise<DaemonClient | 'skew' | 'foreign' | null> {
    try {
      const h = await health(cfg, port);
      if (!h.ok) return null;
      // A daemon left over from a test run serves a temp-dir DB on this port.
      // Its token won't match ours, so every call would 401 and degrade —
      // silently, forever. Refuse it loudly instead.
      if (h.dbPath && path.resolve(h.dbPath) !== path.resolve(expectedDbPath())) {
        console.warn(
          `[daemon-client] port ${port} is held by a foreign daemon (pid ${h.pid}) serving ${h.dbPath} — ` +
          `expected ${expectedDbPath()}. Kill that process; running degraded until then.`,
        );
        return 'foreign';
      }
      const token = readToken(dir) ?? '';
      if (h.protocolVersion !== DAEMON_PROTOCOL_VERSION) {
        await shutdownStaleDaemon(cfg, port, token);
        return 'skew';
      }
      return makeClient(cfg, port, token);
    } catch (err) {
      if (isTransportFailure(err)) return null;
      return null; // any other health-check failure — treat as not-ready, not fatal
    }
  }

  const first = await tryConnect();
  if (first === 'foreign') {
    // Spawning would only fail to bind the squatted port. Degrade for the
    // cooldown window instead of paying that cost on every call.
    markDead();
    return null;
  }
  if (first === 'skew') {
    // Stale daemon shut down above — fall through to the spawn path below,
    // same as the cold-start case, instead of giving up.
  } else if (first) {
    return first;
  }

  if (!autoSpawn) return null;

  const token = ensureToken(dir);
  void token; // ensureToken's side effect (file creation) is what matters here
  const entry = daemonEntryPath();

  try {
    const logPath = path.join(dir, 'daemon.log');
    fs.mkdirSync(dir, { recursive: true });
    const logFd = fs.openSync(logPath, 'a');
    try {
      const child = spawnFn(process.execPath, [entry], {
        detached: true,
        windowsHide: true,
        stdio: ['ignore', logFd, logFd],
        env: buildSpawnEnv(),
      });
      child.on('error', () => {});
      child.unref();
    } finally {
      fs.closeSync(logFd);
    }
  } catch (err) {
    if (!fs.existsSync(entry)) {
      console.warn('[daemon-client] daemon entrypoint not found — run npm run build');
      return null;
    }
    console.warn('[daemon-client] failed to spawn daemon:', err);
    return null;
  }

  const deadline = Date.now() + cfg.daemon.startup_timeout_ms;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, cfg.daemon.poll_interval_ms));
    const result = await tryConnect();
    if (result === 'foreign') { markDead(); return null; }
    if (result === 'skew') continue; // shut down again if it's still stale — keep polling
    if (result) return result;
  }

  console.warn('[daemon-client] daemon did not become ready within startup_timeout_ms');
  markDead();
  return null;
}

function markDead(): void {
  deadUntil = Date.now() + DEAD_COOLDOWN_MS;
}

/**
 * Wraps a per-route DaemonClient call: on a transport-class failure mid-call
 * (daemon died after ensureDaemonReady succeeded earlier this session), mark
 * the daemon dead for the cooldown window and rethrow so the caller degrades
 * for this call — matching ensureDaemonReady's cooldown so later calls in
 * the same window skip straight to degraded instead of paying a retry tax.
 */
export async function callOrMarkDead<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (isTransportFailure(err)) markDead();
    throw err;
  }
}

// Test-only reset — the module-level cooldown state would otherwise leak
// between test cases.
export function __resetDeadCooldownForTests(): void {
  deadUntil = 0;
}
