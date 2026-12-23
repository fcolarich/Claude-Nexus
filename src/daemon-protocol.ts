// Shared wire contract between daemon-server.ts and daemon-client.ts. Both
// sides import from here so request/response shapes and route paths cannot
// drift independently. Mirrors uber-db's src/daemon-protocol.ts pattern.
//
// Version bump rule: bump DAEMON_PROTOCOL_VERSION ONLY on a breaking
// request/response shape change (a field removed, renamed, or its meaning
// changed). Additive optional fields do NOT bump the version.
//
// Most routes below return the exact pre-rendered markdown `text` the MCP
// tool would return — the same rendering the degraded-mode path computes
// inline in mcp/server.ts. This duplicates rendering logic between
// daemon-server.ts and mcp/server.ts's degraded branch for tools that don't
// have an extracted core/*+format.ts pair; daemon-contract-parity.test.ts is
// the guard against the two drifting. /search and /crossref
// are the exception — they carry structured data because core/crossref.ts
// and mcp/format.ts already exist and are shared by both
// modes directly, so no duplication exists there to drift.
import type { CrossrefEntry } from './core/crossref.js';
import type { hybridSearch, hybridSearchMemories } from './core/search.js';
import type { MemoryType } from './core/types.js';
import type { ConsolidateResult } from './core/consolidate.js';
import type { DistillResult } from './core/distill.js';

// 2: recall_by_query takes `record`, returns `scores`; /record_recall added. An old daemon would
// ignore `record: false` and double-record, so skew must shut it down.
export const DAEMON_PROTOCOL_VERSION = 2;

export const ROUTES = {
  health: '/health',              // liveness only — reserved, unauthenticated, never anything else
  diagnostics: '/diagnostics',    // nexus_health — renamed to avoid colliding with the liveness route
  search: '/search',
  context: '/context',
  recall: '/recall',
  recordRecall: '/record_recall', // prompt-runner.ts, after the injection was delivered
  recallByQuery: '/recall_by_query', // new — used by capture/prompt-runner.ts
  shared: '/shared',
  setInit: '/set_init',
  project: '/project',
  sessions: '/sessions',
  searchSession: '/search_session',
  remember: '/remember',
  rememberBatch: '/remember_batch',
  stats: '/stats',
  verify: '/verify',
  feedback: '/feedback',
  consolidate: '/consolidate',
  distill: '/distill',
  crossref: '/crossref',
  shutdown: '/shutdown',
} as const;

export type HealthResponse = {
  ok: boolean;
  pid: number;
  protocolVersion: number;
  buildStamp: string; // hash/mtime of the running dist/daemon-server.js — catches a same-version rebuild
  dbPath: string;
  port: number;
  uptimeMs: number;
};

// ── /search ──────────────────────────────────────────────────────────
export interface SearchRequest {
  query: string;
  project?: string;
  cwd?: string;
  type?: string;
  scope?: string;
  limit?: number;
}
export type AtomResult = Awaited<ReturnType<typeof hybridSearch>>[number];
export type MemoryResult = Awaited<ReturnType<typeof hybridSearchMemories>>[number];
export interface SearchResponse {
  atomResults: AtomResult[];
  memResults: MemoryResult[];
}

// ── /context ─────────────────────────────────────────────────────────
export interface ContextRequest {
  topics: string[];
  project?: string;
  cwd?: string;
}
export interface TextResponse { text: string }

// ── /recall ──────────────────────────────────────────────────────────
export interface RecallRequest {
  project?: string;
  cwd?: string;
  query?: string;
  maxTokens?: number;
  withIds?: boolean;
}

// ── /recall_by_query (new — prompt-runner.ts) ───────────────────────
export interface RecallByQueryRequest {
  project: string | null;
  query: string;
  limit?: number;
  excludeIds?: string[];
  sessionId?: string | null; // for the recall ledger — additive, no version bump
  context?: string | null; // previous assistant message tail for a short follow-up (FEAT-051), additive
  record?: boolean; // false = caller records via /record_recall once delivered
  cwd?: string | null; // enables the project-records lane (FEAT-065) â€” additive
}
export interface RecallByQueryResponse {
  markdown: string;
  itemIds: string[]; // memory ids recalled, for the caller's injected-state dedup
  scores: number[];  // parallel to itemIds, for /record_recall
  recordIds?: string[];    // project records injected (FEAT-065), recorded as source 'archive'
  recordScores?: number[]; // parallel to recordIds
}

// ── /record_recall ───────────────────────────────────────────────────
export interface RecordRecallRequest {
  sessionId: string | null;
  memoryIds: string[];
  scores?: number[];
  prompt?: string; // stored redacted + truncated on the ledger row
  recordIds?: string[];    // project records, recorded as source 'archive'
  recordScores?: number[];
}

// ── /shared, /project ────────────────────────────────────────────────
export interface ProjectRequest { project?: string; cwd?: string }

// ── /set_init ────────────────────────────────────────────────────────
export interface SetInitRequest { id: string; loadAtInit: boolean }

// ── /sessions ────────────────────────────────────────────────────────
/** With `query`, ranks sessions by digest relevance instead of listing them. */
export interface SessionsRequest { project?: string; status?: string; query?: string; cwd?: string; limit?: number }

// ── /search_session ──────────────────────────────────────────────────
export interface SearchSessionRequest {
  sessionId: string;
  query: string;
  maxMatches?: number;
}

// ── /diagnostics (nexus_health) ──────────────────────────────────────
export interface DiagnosticsRequest { type?: string }

// ── /remember ────────────────────────────────────────────────────────
export interface RememberRequest {
  title: string;
  content: string;
  scope: 'global' | 'shared' | 'project';
  memoryType?: MemoryType;
  atomType?: 'memory' | 'feedback' | 'reference' | 'project_note' | 'architecture';
  tags?: string[];
  project?: string;
  cwd?: string;
  confidence?: number;
  loadAtInit?: boolean;
  staleAfter?: string;
}

// ── /remember_batch ──────────────────────────────────────────────────
export interface RememberBatchItem {
  title: string;
  content: string;
  scope?: 'global' | 'shared' | 'project';
  memoryType?: MemoryType;
  tags?: string[];
  confidence?: number;
  loadAtInit?: boolean;
  project?: string;
  staleAfter?: string;
}
export interface RememberBatchRequest {
  memories: RememberBatchItem[];
  scope?: 'global' | 'shared' | 'project';
  memoryType?: MemoryType;
  tags?: string[];
  confidence?: number;
  loadAtInit?: boolean;
  project?: string;
  cwd?: string;
}

// ── /verify ──────────────────────────────────────────────────────────
export interface VerifyRequest { id: string }

// ── /feedback ────────────────────────────────────────────────────────
export interface FeedbackRequest { id: string; helped: boolean }

// ── /consolidate ─────────────────────────────────────────────────────
// Response carries the raw ConsolidateResult (web/server.ts's dashboard
// needs the structured fields) plus the rendered `text` the MCP tool
// returns — one route, two consumers, no reduced projection either way.
export type ConsolidateRequest = Record<string, never>;
export type ConsolidateResponse = ConsolidateResult & TextResponse;

// ── /distill ─────────────────────────────────────────────────────────
export interface DistillRequest {
  project?: string;
  cwd?: string;
  limit?: number;
  dryRun?: boolean;
  since?: string;
}
export type DistillResponse = DistillResult & TextResponse;

// ── /crossref ────────────────────────────────────────────────────────
export interface CrossrefRequest {
  query: string;
  project?: string;
  cwd?: string;
  limit?: number;
}
export interface CrossrefResponse { entries: CrossrefEntry[] }

// ── /stats ───────────────────────────────────────────────────────────
export type StatsRequest = Record<string, never>;

// ── Error envelope ───────────────────────────────────────────────────
export type DaemonErrorCode =
  | 'unauthorized'
  | 'bad_request'
  | 'not_found'
  | 'method_not_allowed'
  | 'payload_too_large'
  | 'internal';

export type DaemonErrorBody = {
  error: string;
  code: DaemonErrorCode;
};
