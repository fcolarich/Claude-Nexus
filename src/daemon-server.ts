// Single-daemon HTTP server. Owns the sole write-capable DB connection for
// everything routed through it, so concurrent Claude Code sessions stop each
// opening their own better-sqlite3 connection / reranker / LLM path.
//
// node:http only, no framework — flat switch on `${method} ${pathname}`,
// mirroring uber-db's src/daemon-server.ts.
import * as http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { readFile, writeFile } from 'node:fs/promises';
import matter from 'gray-matter';
import type Database from 'better-sqlite3';

import { openDatabase, initializeSchema } from './core/database.js';
import { getNexusConfig } from './core/config.js';
import { withSchemaLock } from './core/schema-lock.js';
import { runWithBusyRetry } from './core/db-retry.js';
import { ensureToken, isAuthorized } from './daemon-auth.js';
import { resolveProjectFromCwd } from './core/project-root.js';
import { searchSessionDigests, formatSessionDigestHits } from './core/session-search.js';
import { crossref } from './core/crossref.js';
import { extractIdentifiers, unionIdentifiers } from './core/identifiers.js';
import type { Atom, MemoryType, DecayClass } from './core/types.js';
import {
  hybridSearch,
  hybridSearchMemories,
  fetchContext,
  fetchMemoryContext,
  getSharedKnowledge,
  getProjectContext,
  listSessions,
  searchSession,
  getDiagnostics,
  getStats,
} from './core/search.js';
import type { SessionSearchResult } from './core/search.js';
import { recallMemories, recallByQuery } from './core/recall.js';
import { verifyMemory, recordFeedback, insertMemory, embedMemory, rememberBatch, getMemory } from './core/memories.js';
import { injectionRejection } from './capture/injection-guard.js';
import { consolidateMemories, formatPromotions } from './core/consolidate.js';
import { consolidateDue, markConsolidate, DEFAULT_CONSOLIDATE_STATE } from './core/schedule.js';
import { confirmMemoryDuplicate } from './core/memory-dedup-confirm.js';
import { callModel } from './core/llm.js';
import { findExpiredMemories } from './core/governance.js';
import { formatCaptureStatus, formatExpiredMemories, formatRecallLedger } from './mcp/format.js';
import { getRecallLedgerStats, recordRecallEvents } from './core/recall-events.js';
import { distillMemories, formatDistillResult } from './core/distill.js';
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
  type RecordRecallRequest,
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
  type DaemonErrorCode,
} from './daemon-protocol.js';

// ---------------------------------------------------------------------------
// Build stamp — hash of this compiled file's own contents, computed once at
// startup. Catches a `dist/` rebuild the protocol version didn't bump, the
// exact gap distill-sweep.mjs's own pinned-build comment documents.
// ---------------------------------------------------------------------------

function computeBuildStamp(): string {
  try {
    const here = fileURLToPath(import.meta.url);
    const contents = fs.readFileSync(here);
    return crypto.createHash('sha256').update(contents).digest('hex').slice(0, 16);
  } catch {
    return 'unknown';
  }
}

const BUILD_STAMP = computeBuildStamp();

// ---------------------------------------------------------------------------
// Shared paths — under ~/.claude/memories, the existing nexus.db home, not a
// new dotdir.
// ---------------------------------------------------------------------------

function nexusDir(): string {
  return path.join(os.homedir(), '.claude', 'memories');
}

function daemonJsonPath(): string {
  return path.join(nexusDir(), 'daemon.json');
}

function schemaLockPath(): string {
  return path.join(nexusDir(), 'schema.lock');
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

function writeDaemonRecord(record: DaemonRecord): void {
  try {
    fs.mkdirSync(nexusDir(), { recursive: true });
    fs.writeFileSync(daemonJsonPath(), JSON.stringify(record, null, 2), 'utf-8');
  } catch (err) {
    // Discovery is advisory only — a failed write must never take down a
    // working daemon.
    console.error('[daemon-server] failed to write daemon.json (non-fatal):', err);
  }
}

function removeDaemonRecordIfOurs(): void {
  try {
    const raw = fs.readFileSync(daemonJsonPath(), 'utf-8');
    const record = JSON.parse(raw) as Partial<DaemonRecord>;
    if (record.pid !== process.pid) return; // not ours — a losing EADDRINUSE process must not delete the winner's record
    fs.unlinkSync(daemonJsonPath());
  } catch {
    // Missing/malformed record, or already gone — nothing to do.
  }
}

// ---------------------------------------------------------------------------
// Error envelope
// ---------------------------------------------------------------------------

function writeError(res: ServerResponse, status: number, code: DaemonErrorCode, message: string): void {
  if (res.headersSent) return;
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: message, code }));
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

// ---------------------------------------------------------------------------
// Body reading — 1MB hard cap, malformed JSON -> 400.
// ---------------------------------------------------------------------------

const MAX_BODY_BYTES = 1_000_000;

class BodyTooLargeError extends Error {}
class BodyMalformedError extends Error {}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    let settled = false;

    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        settled = true;
        reject(new BodyTooLargeError());
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf-8')));
      } catch {
        reject(new BodyMalformedError());
      }
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

// ---------------------------------------------------------------------------
// Shared memory-type maps (duplicated from mcp/server.ts's degraded-mode
// copy — small static config, not worth an extraction; kept in sync by
// daemon-contract-parity.test.ts).
// ---------------------------------------------------------------------------

const ATOM_TYPE_TO_MEMORY_TYPE: Record<string, MemoryType> = {
  memory: 'insight',
  feedback: 'correction',
  reference: 'reference',
  project_note: 'decision',
  architecture: 'decision',
};

const MEMORY_TYPE_DECAY: Record<MemoryType, DecayClass> = {
  preference: 'stable',
  convention: 'stable',
  reference: 'stable',
  decision: 'architecture',
  insight: 'implementation',
  correction: 'api_contract',
  failure: 'api_contract',
  tool_quirk: 'api_contract',
  handoff: 'implementation',
};

function renderSessionSearch(r: SessionSearchResult): string {
  if (r.status === 'session-not-found') {
    return r.detail ?? `No session found for session_id "${r.sessionId}"`;
  }
  if (r.status === 'no-content') {
    return r.detail ?? `No content available for session ${r.sessionId}.`;
  }
  if (r.status === 'no-matches') {
    const searched = r.sourcesChecked.length > 0 ? r.sourcesChecked.join(', ') : 'nothing';
    return `No matches for "${r.query}" in session ${r.sessionId}. Searched: ${searched}.`;
  }
  const lines = r.matches.map(m => `- line ${m.line} (${m.occurrences} occurrence${m.occurrences === 1 ? '' : 's'}): ${m.snippet}`);
  const truncNote = r.truncated ? `\n(truncated — ${r.totalMatches} total matches, showing ${r.matches.length})` : '';
  return `Source: ${r.source} (${r.totalMatches} match${r.totalMatches === 1 ? '' : 'es'})\n\n${lines.join('\n')}${truncNote}`;
}

const HEALTH_DETAIL_LIMIT = 50;

// ---------------------------------------------------------------------------
// DaemonDeps / DaemonHandle — the seam that makes this file testable without
// a real DB.
// ---------------------------------------------------------------------------

export interface DaemonDeps {
  db?: Database.Database;
  consolidateMemoriesFn?: typeof consolidateMemories;
  distillMemoriesFn?: typeof distillMemories;
  // Off unless set: an injected test DB must never trigger real model calls.
  schedule?: { statePath: string; everyHours: number; checkMs?: number; firstCheckMs?: number };
}

export interface DaemonHandle {
  port: number;
  stop(): Promise<void>;
}

export class DaemonListenError extends Error {
  code: string;
  constructor(message: string, code: string) {
    super(message);
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// startDaemon
// ---------------------------------------------------------------------------

export async function startDaemon(overrides?: { port?: number; host?: string }, deps?: DaemonDeps): Promise<DaemonHandle> {
  const cfg = getNexusConfig();
  // NEXUS_DAEMON_PORT lets a spawned child (which always calls startDaemon()
  // with no overrides from main()) still bind an ephemeral port — needed so
  // tests can spawn a real daemon without colliding with a real one already
  // running on the configured default port.
  const envPort = process.env.NEXUS_DAEMON_PORT ? Number(process.env.NEXUS_DAEMON_PORT) : undefined;
  const port = overrides?.port ?? envPort ?? cfg.daemon.port;
  const host = overrides?.host ?? cfg.daemon.host;

  const db = deps?.db ?? openDatabase();
  if (!deps?.db) {
    db.pragma(`busy_timeout = ${cfg.daemon.busy_timeout_ms}`);
    await withSchemaLock(schemaLockPath(), () => initializeSchema(db));
  }

  const consolidateMemoriesFn = deps?.consolidateMemoriesFn ?? consolidateMemories;
  const distillMemoriesFn = deps?.distillMemoriesFn ?? distillMemories;
  const schedule = deps?.db ? deps.schedule
    : deps?.schedule ?? { statePath: DEFAULT_CONSOLIDATE_STATE, everyHours: getNexusConfig().daemon.consolidate_every_hours };

  const token = ensureToken(nexusDir());
  const startedAt = Date.now();

  // Serialize consolidate/distill against concurrent callers on this daemon.
  // No job queue / SSE (see design review) — the only automatic distill
  // cadence deliberately bypasses the daemon via its own connection, so the
  // only real concurrency this needs to guard is two interactive sessions
  // hitting the daemon at the same time.
  let consolidateChain: Promise<unknown> = Promise.resolve();
  let distillChain: Promise<unknown> = Promise.resolve();
  function serialize<T>(getChain: () => Promise<unknown>, setChain: (p: Promise<unknown>) => void, fn: () => Promise<T>): Promise<T> {
    const result = getChain().then(fn, fn);
    setChain(result.catch(() => {}));
    return result;
  }

  // -------------------------------------------------------------------
  // Route handlers
  // -------------------------------------------------------------------

  async function handleHealth(_req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body: HealthResponse = {
      ok: true,
      pid: process.pid,
      protocolVersion: DAEMON_PROTOCOL_VERSION,
      buildStamp: BUILD_STAMP,
      dbPath: cfg.daemon.host, // placeholder overwritten below (kept for type shape clarity)
      port: (server.address() as { port: number } | null)?.port ?? port,
      uptimeMs: Date.now() - startedAt,
    };
    body.dbPath = getDbPathForHealth();
    writeJson(res, 200, body);
  }

  function getDbPathForHealth(): string {
    try {
      return (db.pragma('database_list') as { file: string }[])[0]?.file ?? '';
    } catch {
      return '';
    }
  }

  async function handleSearch(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = (await readJsonBody(req)) as Partial<SearchRequest>;
    if (typeof body.query !== 'string' || body.query.length === 0) {
      writeError(res, 400, 'bad_request', 'missing or invalid required field: query');
      return;
    }
    const effectiveProject = body.project ?? (body.cwd ? resolveProjectFromCwd(db, body.cwd) : undefined);
    const cap = body.limit ?? 10;
    const [atomResults, memResults] = await Promise.all([
      hybridSearch(db, body.query, { project: effectiveProject, type: body.type, scope: body.scope, limit: cap }),
      hybridSearchMemories(db, body.query, { project: effectiveProject, scope: body.scope, limit: cap }),
    ]);
    const responseBody: SearchResponse = { atomResults, memResults };
    writeJson(res, 200, responseBody);
  }

  async function handleContext(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = (await readJsonBody(req)) as Partial<ContextRequest>;
    if (!Array.isArray(body.topics)) {
      writeError(res, 400, 'bad_request', 'missing or invalid required field: topics');
      return;
    }
    const effectiveProject = body.project ?? (body.cwd ? resolveProjectFromCwd(db, body.cwd) : undefined);
    const memMerged = fetchMemoryContext(db, body.topics, { project: effectiveProject });
    const atomMerged = fetchContext(db, body.topics, { project: effectiveProject });
    if (!memMerged && !atomMerged) {
      writeJson(res, 200, { text: 'No knowledge found for the given topics.' } satisfies TextResponse);
      return;
    }
    const parts: string[] = [];
    if (memMerged) parts.push(memMerged);
    if (atomMerged) parts.push(atomMerged);
    writeJson(res, 200, { text: parts.join('\n\n---\n\n') } satisfies TextResponse);
  }

  async function handleRecall(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = (await readJsonBody(req)) as Partial<RecallRequest>;
    const effectiveProject = body.project ?? (body.cwd ? resolveProjectFromCwd(db, body.cwd) : null);
    const result = recallMemories(db, { project: effectiveProject, query: body.query, maxTokens: body.maxTokens, withIds: body.withIds });
    const text = result.items.length === 0 ? 'No memories recalled.' : result.markdown;
    writeJson(res, 200, { text } satisfies TextResponse);
  }

  async function handleRecallByQuery(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = (await readJsonBody(req)) as Partial<RecallByQueryRequest>;
    if (typeof body.query !== 'string' || body.query.length === 0) {
      writeError(res, 400, 'bad_request', 'missing or invalid required field: query');
      return;
    }
    const result = await recallByQuery(db, {
      project: body.project ?? null,
      query: body.query,
      context: typeof body.context === 'string' ? body.context : null,
      limit: body.limit,
      excludeIds: body.excludeIds,
      sessionId: body.sessionId ?? null,
      record: body.record,
      cwd: typeof body.cwd === 'string' ? body.cwd : null,
    });
    const responseBody: RecallByQueryResponse = {
      markdown: result.markdown,
      itemIds: result.items.map(i => i.memory.id),
      scores: result.items.map(i => i.score),
      recordIds: (result.records ?? []).map(r => r.id),
      recordScores: (result.records ?? []).map(r => r.score),
    };
    writeJson(res, 200, responseBody);
  }

  async function handleRecordRecall(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = (await readJsonBody(req)) as Partial<RecordRecallRequest>;
    if (!Array.isArray(body.memoryIds)) {
      writeError(res, 400, 'bad_request', 'missing or invalid required field: memoryIds');
      return;
    }
    const prompt = typeof body.prompt === 'string' ? body.prompt : undefined;
    recordRecallEvents(db, { sessionId: body.sessionId ?? null, source: 'prompt', memoryIds: body.memoryIds, scores: body.scores, prompt });
    if (Array.isArray(body.recordIds)) {
      recordRecallEvents(db, { sessionId: body.sessionId ?? null, source: 'archive', memoryIds: body.recordIds, scores: body.recordScores, prompt });
    }
    writeJson(res, 200, { text: 'ok' } satisfies TextResponse);
  }

  async function handleShared(_req: IncomingMessage, res: ServerResponse): Promise<void> {
    const merged = getSharedKnowledge(db);
    writeJson(res, 200, { text: merged ?? 'No shared knowledge atoms found.' } satisfies TextResponse);
  }

  async function handleSetInit(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = (await readJsonBody(req)) as Partial<SetInitRequest>;
    if (typeof body.id !== 'string' || typeof body.loadAtInit !== 'boolean') {
      writeError(res, 400, 'bad_request', 'missing or invalid required fields: id, loadAtInit');
      return;
    }
    const atom = db.prepare(`SELECT * FROM atoms WHERE id = ?`).get(body.id) as Atom | undefined;
    if (!atom) {
      writeJson(res, 200, { text: `Error: atom not found with id ${body.id}` } satisfies TextResponse);
      return;
    }
    if (atom.scope === 'project') {
      writeJson(res, 200, { text: 'Error: load_at_init only applies to global or shared atoms (this atom is project-scoped)' } satisfies TextResponse);
      return;
    }

    const raw = await readFile(atom.source_path, 'utf-8');
    const parsed = matter(raw);
    parsed.data.load_at_init = body.loadAtInit;
    await writeFile(atom.source_path, matter.stringify(parsed.content, parsed.data), 'utf-8');

    runWithBusyRetry(() => db.prepare(`UPDATE atoms SET load_at_init = ? WHERE id = ?`).run(body.loadAtInit ? 1 : 0, body.id));

    writeJson(res, 200, { text: `"${atom.title}" — load_at_init set to ${body.loadAtInit}` } satisfies TextResponse);
  }

  async function handleProject(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = (await readJsonBody(req)) as Partial<ProjectRequest>;
    const effectiveProject = body.project ?? (body.cwd ? resolveProjectFromCwd(db, body.cwd) : undefined);
    if (!effectiveProject) {
      writeJson(res, 200, { text: 'Error: provide project or cwd.' } satisfies TextResponse);
      return;
    }
    const merged = getProjectContext(db, effectiveProject);
    writeJson(res, 200, { text: merged ?? `No atoms found for project: ${effectiveProject}` } satisfies TextResponse);
  }

  async function handleSessions(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = (await readJsonBody(req)) as Partial<SessionsRequest>;
    const query = (body.query ?? '').trim();
    if (query) {
      const project = body.project ?? (body.cwd ? resolveProjectFromCwd(db, body.cwd) : undefined);
      const hits = await searchSessionDigests(db, query, { project, limit: body.limit });
      writeJson(res, 200, { text: formatSessionDigestHits(query, hits) } satisfies TextResponse);
      return;
    }
    const sessions = listSessions(db, { project: body.project, status: body.status });
    if (sessions.length === 0) {
      writeJson(res, 200, { text: 'No sessions found.' } satisfies TextResponse);
      return;
    }
    const lines = sessions.slice(0, 20).map(s => {
      const branch = s.git_branch ? ` (${s.git_branch})` : '';
      const date = s.last_active ? new Date(s.last_active).toLocaleDateString() : 'unknown';
      const transcriptPath = s.jsonl_path ? s.jsonl_path : '(none)';
      return `- **[${s.status}]** ${s.project}${branch} — ${date}, ${s.message_count} msgs, ${s.subagent_count} subagents\n  transcript_path: ${transcriptPath}${s.summary ? `\n  ${s.summary.slice(0, 120)}` : ''}`;
    });
    writeJson(res, 200, { text: `# Sessions (${sessions.length} total)\n\n${lines.join('\n')}` } satisfies TextResponse);
  }

  async function handleSearchSession(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = (await readJsonBody(req)) as Partial<SearchSessionRequest>;
    const trimmed = (body.query ?? '').trim();
    if (typeof body.sessionId !== 'string' || !trimmed) {
      writeError(res, 400, 'bad_request', 'missing or invalid required fields: sessionId, query');
      return;
    }
    const result = searchSession(db, body.sessionId, trimmed, { maxMatches: body.maxMatches });
    writeJson(res, 200, { text: renderSessionSearch(result) } satisfies TextResponse);
  }

  async function handleDiagnostics(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = (await readJsonBody(req)) as Partial<DiagnosticsRequest>;
    const diags = getDiagnostics(db, body.type, HEALTH_DETAIL_LIMIT);
    const stats = getStats(db);
    const totalForType = body.type ? (stats.diagnosticsByType[body.type] ?? 0) : stats.totalDiagnostics;
    const omitted = totalForType - diags.length;

    const summary = `# Nexus Health Report

**Atoms:** ${stats.totalAtoms} | **Links:** ${stats.totalLinks} | **Sessions:** ${stats.totalSessions}
**Issues:** ${stats.totalDiagnostics}
${formatCaptureStatus(stats)}
${formatExpiredMemories(findExpiredMemories(db))}

${Object.entries(stats.diagnosticsByType).map(([t, c]) => `- ${t}: ${c}`).join('\n')}

## Details${body.type ? ` (${body.type})` : ''} — showing ${diags.length} of ${totalForType}

${diags.map(d => `- **[${d.type}]** ${d.message}${d.details ? `\n  ${d.details}` : ''}`).join('\n')}${omitted > 0 ? `\n- ...and ${omitted} more (pass \`type\` to narrow, or query the diagnostics table directly)` : ''}`;

    writeJson(res, 200, { text: summary } satisfies TextResponse);
  }

  async function handleRemember(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = (await readJsonBody(req)) as Partial<RememberRequest>;
    if (typeof body.title !== 'string' || typeof body.content !== 'string' || !body.scope) {
      writeError(res, 400, 'bad_request', 'missing or invalid required fields: title, content, scope');
      return;
    }
    const rejected = injectionRejection({ title: body.title, body: body.content });
    if (rejected) {
      writeError(res, 400, 'bad_request', rejected);
      return;
    }
    const effectiveProject = body.project ?? (body.cwd ? resolveProjectFromCwd(db, body.cwd) : undefined);
    const resolvedMemType: MemoryType =
      body.memoryType ?? (body.atomType ? ATOM_TYPE_TO_MEMORY_TYPE[body.atomType] ?? 'insight' : 'insight');

    const { id, inserted } = runWithBusyRetry(() => insertMemory(db, {
      title: body.title!,
      body: body.content!,
      memory_type: resolvedMemType,
      scope: body.scope!,
      project: effectiveProject ?? null,
      confidence: body.confidence ?? getNexusConfig().remember.start_confidence,
      decay_class: MEMORY_TYPE_DECAY[resolvedMemType],
      review_status: 'approved',
      source_session_id: null,
      discovered_from: null,
      tags: body.tags ?? [],
      promotion_target: 'none',
      load_at_init: body.loadAtInit ?? false,
      stale_after: body.staleAfter,
    }));

    embedMemory(db, id).catch(() => {});

    const statusMsg = inserted ? 'Memory stored' : 'Memory already exists (content-addressed dedup)';
    const text = `${statusMsg}: "${body.title}"\nID: ${id}\nType: ${resolvedMemType} | Scope: ${body.scope} | Confidence: ${Math.round((body.confidence ?? getNexusConfig().remember.start_confidence) * 100)}%`;
    writeJson(res, 200, { text } satisfies TextResponse);
  }

  async function handleRememberBatch(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = (await readJsonBody(req)) as Partial<RememberBatchRequest>;
    if (!Array.isArray(body.memories) || body.memories.length === 0) {
      writeError(res, 400, 'bad_request', 'missing or invalid required field: memories');
      return;
    }
    const rejections = body.memories
      .map((m, i) => injectionRejection({ title: String(m.title), body: String(m.content) }, `Item [${i}] "${m.title}"`))
      .filter(Boolean);
    if (rejections.length) {
      writeError(res, 400, 'bad_request', `Batch rejected, nothing written. ${rejections.join(' ')}`);
      return;
    }
    const defaultProject = body.project ?? (body.cwd ? resolveProjectFromCwd(db, body.cwd) : undefined);

    const items = body.memories.map((m) => {
      const resolvedMemType: MemoryType = m.memoryType ?? body.memoryType ?? 'insight';
      const effProject = m.project ?? defaultProject ?? null;
      return {
        title: m.title,
        body: m.content,
        memory_type: resolvedMemType,
        scope: (m.scope ?? body.scope ?? 'project') as 'global' | 'shared' | 'project',
        project: effProject,
        confidence: m.confidence ?? body.confidence ?? getNexusConfig().remember.start_confidence,
        decay_class: MEMORY_TYPE_DECAY[resolvedMemType],
        review_status: 'approved' as const,
        source_session_id: null,
        discovered_from: null,
        tags: m.tags ?? body.tags ?? [],
        promotion_target: 'none' as const,
        load_at_init: m.loadAtInit ?? body.loadAtInit ?? false,
        stale_after: m.staleAfter,
      };
    });

    const { results } = await rememberBatch(db, items);
    const written = results.filter(r => r.status === 'written').length;
    const duplicates = results.filter(r => r.status === 'duplicate').length;
    const errors = results.filter(r => r.status === 'error').length;

    const lines = results.map((r) => {
      const label = body.memories![r.index].title;
      if (r.status === 'error') return `  [${r.index}] ERROR: ${label} — ${r.reason}`;
      return `  [${r.index}] ${r.status}: ${label} (${r.id})`;
    });

    writeJson(res, 200, { text: `Batch: ${written} written, ${duplicates} duplicates, ${errors} errors\n${lines.join('\n')}` } satisfies TextResponse);
  }

  async function handleStats(_req: IncomingMessage, res: ServerResponse): Promise<void> {
    const stats = getStats(db);
    const reviewSummary = Object.entries(stats.memoriesByReview).map(([s, c]) => `${s}(${c})`).join(', ') || 'none';
    const text = `# Nexus Stats

**Total Atoms:** ${stats.totalAtoms} (${stats.embeddedAtoms} embedded)
**By Type:** ${Object.entries(stats.atomsByType).map(([t, c]) => `${t}(${c})`).join(', ')}
**By Scope:** ${Object.entries(stats.atomsByScope).map(([s, c]) => `${s}(${c})`).join(', ')}
**By Project:** ${Object.entries(stats.atomsByProject).map(([p, c]) => `${p}(${c})`).join(', ')}
**Memories:** ${stats.totalMemories} (${stats.embeddedMemories} embedded) — review: ${reviewSummary}
**Links:** ${stats.totalLinks}
**Sessions:** ${stats.totalSessions}
**Diagnostics:** ${stats.totalDiagnostics}
**Session searches:** ${stats.totalSessionSearches} total (compacted: ${stats.sessionSearchesBySource.compacted}, full: ${stats.sessionSearchesBySource.full}, none: ${stats.sessionSearchesBySource.none})
${formatRecallLedger(getRecallLedgerStats(db))}`;
    writeJson(res, 200, { text } satisfies TextResponse);
  }

  async function handleVerify(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = (await readJsonBody(req)) as Partial<VerifyRequest>;
    if (typeof body.id !== 'string') {
      writeError(res, 400, 'bad_request', 'missing or invalid required field: id');
      return;
    }
    const ok = runWithBusyRetry(() => verifyMemory(db, body.id!));
    writeJson(res, 200, { text: ok ? `Memory ${body.id} reverified — decay clock reset.` : `Error: memory not found: ${body.id}` } satisfies TextResponse);
  }

  async function handleFeedback(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = (await readJsonBody(req)) as Partial<FeedbackRequest>;
    if (typeof body.id !== 'string' || typeof body.helped !== 'boolean') {
      writeError(res, 400, 'bad_request', 'missing or invalid required fields: id, helped');
      return;
    }
    const ok = runWithBusyRetry(() => recordFeedback(db, body.id!, body.helped!));
    writeJson(res, 200, { text: ok ? `Feedback recorded for ${body.id} (helped=${body.helped}).` : `Error: memory not found: ${body.id}` } satisfies TextResponse);
  }

  async function handleConsolidate(_req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (schedule) markConsolidate(schedule.statePath, { startedAt: new Date().toISOString(), trigger: 'manual' });
    const r = await serialize(() => consolidateChain, (p) => { consolidateChain = p; }, () =>
      consolidateMemoriesFn(db, undefined, undefined, (db, a, b) => confirmMemoryDuplicate(db, a, b, callModel))
    );
    const text = `Consolidation complete: ${r.embedded} embedded, ${r.merged} merged, ${r.pruned} pruned, ${r.demoted} demoted, ${r.reinforced} reinforced, ${r.retired} retired (never helped), ${r.deadWeight.neverHelped + r.deadWeight.unreviewed} retired as dead weight (${r.deadWeight.neverHelped} never helped, ${r.deadWeight.unreviewed} unreviewed), ${r.deadRefs} demoted (dead file refs), ${r.contradictionPairsChecked} contradiction pair(s) checked (${r.contradictionsFlagged} flagged, ${r.contradictionsSuperseded} superseded).${formatPromotions(r.promotions, r.promotionsApplied)}`;
    writeJson(res, 200, { ...r, text } satisfies ConsolidateResponse);
  }

  async function handleDistill(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = (await readJsonBody(req)) as Partial<DistillRequest>;
    // Client gone (timeout, cancelled call) before we answered: stop the job so it
    // neither keeps burning LLM calls nor holds distillChain against later callers.
    const ac = new AbortController();
    res.on('close', () => { if (!res.writableFinished) ac.abort(); });
    // The budget starts when the job does, not when the request queued.
    const run = () => distillMemoriesFn(
      db, {
        project: body.project, cwd: body.cwd, limit: body.limit, dryRun: body.dryRun, since: body.since,
        signal: AbortSignal.any([ac.signal, AbortSignal.timeout(cfg.daemon.distill_budget_ms)]),
      },
      undefined, callModel, (db, a, b) => confirmMemoryDuplicate(db, a, b, callModel)
    );
    // A dry run only counts rows, so it must not queue behind a long real run.
    const r = body.dryRun ? await run() : await serialize(() => distillChain, (p) => { distillChain = p; }, run);
    writeJson(res, 200, { ...r, text: formatDistillResult(r) } satisfies DistillResponse);
  }

  async function handleCrossref(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = (await readJsonBody(req)) as Partial<CrossrefRequest>;
    if (typeof body.query !== 'string' || body.query.length === 0) {
      writeError(res, 400, 'bad_request', 'missing or invalid required field: query');
      return;
    }
    const effectiveProject = body.project ?? (body.cwd ? resolveProjectFromCwd(db, body.cwd) : undefined);
    const entries = await crossref(db, body.query, { project: effectiveProject, limit: body.limit });
    writeJson(res, 200, { entries } satisfies CrossrefResponse);
  }

  async function handleShutdown(res: ServerResponse): Promise<void> {
    writeJson(res, 202, { stopping: true });
    setImmediate(() => {
      void gracefulStop().catch(err => console.error('[daemon-server] shutdown stop failed:', err));
    });
  }

  // -------------------------------------------------------------------
  // Dispatcher
  // -------------------------------------------------------------------

  const knownRoutes: Record<string, string> = {
    [ROUTES.search]: 'POST',
    [ROUTES.context]: 'POST',
    [ROUTES.recall]: 'POST',
    [ROUTES.recallByQuery]: 'POST',
    [ROUTES.recordRecall]: 'POST',
    [ROUTES.shared]: 'POST',
    [ROUTES.setInit]: 'POST',
    [ROUTES.project]: 'POST',
    [ROUTES.sessions]: 'POST',
    [ROUTES.searchSession]: 'POST',
    [ROUTES.diagnostics]: 'POST',
    [ROUTES.remember]: 'POST',
    [ROUTES.rememberBatch]: 'POST',
    [ROUTES.stats]: 'POST',
    [ROUTES.verify]: 'POST',
    [ROUTES.feedback]: 'POST',
    [ROUTES.consolidate]: 'POST',
    [ROUTES.distill]: 'POST',
    [ROUTES.crossref]: 'POST',
    [ROUTES.shutdown]: 'POST',
  };

  async function dispatch(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://internal');
    const pathname = url.pathname;
    const method = req.method ?? 'GET';

    if (pathname === ROUTES.health) {
      if (method !== 'GET') { writeError(res, 405, 'method_not_allowed', 'use GET'); return; }
      await handleHealth(req, res);
      return;
    }

    // Resolve the route (and its allowed method) BEFORE the auth gate — an
    // unknown path must 404 regardless of token, not leak a 401 that implies
    // the path is a real (if unauthorized) endpoint.
    const expectedMethod = knownRoutes[pathname];
    if (expectedMethod === undefined) {
      writeError(res, 404, 'not_found', `unknown route: ${method} ${pathname}`);
      return;
    }
    if (method !== expectedMethod) {
      writeError(res, 405, 'method_not_allowed', `use ${expectedMethod}`);
      return;
    }
    if (!isAuthorized(req, token)) {
      writeError(res, 401, 'unauthorized', 'missing or invalid X-Nexus-Token');
      return;
    }

    switch (pathname) {
      case ROUTES.search: return handleSearch(req, res);
      case ROUTES.context: return handleContext(req, res);
      case ROUTES.recall: return handleRecall(req, res);
      case ROUTES.recallByQuery: return handleRecallByQuery(req, res);
      case ROUTES.recordRecall: return handleRecordRecall(req, res);
      case ROUTES.shared: return handleShared(req, res);
      case ROUTES.setInit: return handleSetInit(req, res);
      case ROUTES.project: return handleProject(req, res);
      case ROUTES.sessions: return handleSessions(req, res);
      case ROUTES.searchSession: return handleSearchSession(req, res);
      case ROUTES.diagnostics: return handleDiagnostics(req, res);
      case ROUTES.remember: return handleRemember(req, res);
      case ROUTES.rememberBatch: return handleRememberBatch(req, res);
      case ROUTES.stats: return handleStats(req, res);
      case ROUTES.verify: return handleVerify(req, res);
      case ROUTES.feedback: return handleFeedback(req, res);
      case ROUTES.consolidate: return handleConsolidate(req, res);
      case ROUTES.distill: return handleDistill(req, res);
      case ROUTES.crossref: return handleCrossref(req, res);
      case ROUTES.shutdown: return handleShutdown(res);
    }
  }

  // -------------------------------------------------------------------
  // HTTP server
  // -------------------------------------------------------------------

  const server = http.createServer((req, res) => {
    void dispatch(req, res).catch((err: unknown) => {
      if (err instanceof BodyTooLargeError) {
        writeError(res, 413, 'payload_too_large', 'request body exceeds 1MB');
        return;
      }
      if (err instanceof BodyMalformedError) {
        writeError(res, 400, 'bad_request', 'malformed JSON body');
        return;
      }
      console.error('[daemon-server] handler error:', err);
      writeError(res, 500, 'internal', 'internal server error');
    });
  });

  const sockets = new Set<Socket>();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', (err: NodeJS.ErrnoException) => {
        if (err.code === 'EADDRINUSE') {
          reject(new DaemonListenError(`daemon port ${port} already in use`, 'EADDRINUSE'));
        } else {
          reject(new DaemonListenError(err.message, err.code ?? 'UNKNOWN'));
        }
      });
      server.listen(port, host, () => resolve());
    });
  } catch (err) {
    // A losing EADDRINUSE race (or any other listen failure) must not leak
    // the DB handle we just opened — an open better-sqlite3 connection on
    // Windows locks the file, which would otherwise wedge any real caller
    // that retries against the same dbPath.
    if (!deps?.db) {
      try { db.close(); } catch { /* best-effort */ }
    }
    throw err;
  }

  const boundPort = (server.address() as { port: number }).port;

  writeDaemonRecord({
    pid: process.pid,
    port: boundPort,
    host,
    protocolVersion: DAEMON_PROTOCOL_VERSION,
    buildStamp: BUILD_STAMP,
    startedAt,
    dbPath: getDbPathForHealth(),
  });

  // Stamped before the run, so a crash mid-consolidate waits a full interval rather
  // than retrying on every check. Cross-process overlap with the web server or a
  // degraded MCP consolidate is accepted; SQLite's busy_timeout serializes writes.
  const scheduledConsolidate = async () => {
    if (!schedule || !consolidateDue(schedule.statePath, schedule.everyHours)) return;
    const startedAt = new Date().toISOString();
    markConsolidate(schedule.statePath, { startedAt, trigger: 'schedule' });
    try {
      const result = await serialize(() => consolidateChain, (p) => { consolidateChain = p; }, () =>
        consolidateMemoriesFn(db, undefined, undefined, (db, a, b) => confirmMemoryDuplicate(db, a, b, callModel))
      );
      markConsolidate(schedule.statePath, { startedAt, trigger: 'schedule', result });
      console.error(`[daemon-server] scheduled consolidate: ${JSON.stringify(result)}`);
    } catch (err) {
      console.error('[daemon-server] scheduled consolidate failed:', err);
    }
  };
  const timers = schedule ? [
    setTimeout(() => { void scheduledConsolidate(); }, schedule.firstCheckMs ?? 600_000),
    setInterval(() => { void scheduledConsolidate(); }, schedule.checkMs ?? 3_600_000),
  ] : [];
  for (const t of timers) t.unref?.();

  let stopPromise: Promise<void> | undefined;

  async function gracefulStop(): Promise<void> {
    if (stopPromise) return stopPromise;

    stopPromise = (async () => {
      for (const t of timers) clearTimeout(t);
      await new Promise<void>((resolve) => server.close(() => resolve()));
      for (const socket of sockets) socket.destroy();
      // Drain any in-flight consolidate/distill before closing the DB.
      await Promise.allSettled([consolidateChain, distillChain]);
      if (!deps?.db) {
        try { db.close(); } catch (err) { console.error('[daemon-server] db.close failed:', err); }
      }
      removeDaemonRecordIfOurs();
    })();

    return stopPromise;
  }

  return { port: boundPort, stop: gracefulStop };
}

// ---------------------------------------------------------------------------
// Run-as-main entrypoint guard
// ---------------------------------------------------------------------------

/** The daemon's stdout and stderr are appended to daemon.log, which adds no time of its own. */
export function timestampConsole(): void {
  for (const level of ['log', 'warn', 'error'] as const) {
    const write = console[level].bind(console);
    console[level] = (...args: unknown[]) => write(new Date().toISOString(), ...args);
  }
}

async function main(): Promise<void> {
  timestampConsole();
  try {
    await startDaemon();
  } catch (err) {
    if (err instanceof DaemonListenError && err.code === 'EADDRINUSE') {
      // A racing client treats a nonzero child exit as spawn failure and
      // gives up early — exit 0 so it instead re-pings and finds the winner.
      console.error('[daemon-server] daemon already running');
      process.exit(0);
    }
    console.error('[daemon-server] fatal startup error:', err);
    process.exit(1);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main();
}
