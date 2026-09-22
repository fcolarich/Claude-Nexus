import type { CrossrefEntry } from './core/crossref.js';
import type { PromotionCandidate } from './core/promotions.js';
import type { hybridSearch, hybridSearchMemories } from './core/search.js';
import type { MemoryType } from './core/types.js';
import type { ConsolidateResult } from './core/consolidate.js';
import type { DistillResult } from './core/distill.js';
export declare const DAEMON_PROTOCOL_VERSION = 1;
export declare const ROUTES: {
    readonly health: "/health";
    readonly diagnostics: "/diagnostics";
    readonly search: "/search";
    readonly context: "/context";
    readonly recall: "/recall";
    readonly recallByQuery: "/recall_by_query";
    readonly shared: "/shared";
    readonly setInit: "/set_init";
    readonly project: "/project";
    readonly sessions: "/sessions";
    readonly searchSession: "/search_session";
    readonly remember: "/remember";
    readonly rememberBatch: "/remember_batch";
    readonly stats: "/stats";
    readonly verify: "/verify";
    readonly feedback: "/feedback";
    readonly consolidate: "/consolidate";
    readonly distill: "/distill";
    readonly crossref: "/crossref";
    readonly promotions: "/promotions";
    readonly markPromoted: "/mark_promoted";
    readonly shutdown: "/shutdown";
};
export type HealthResponse = {
    ok: boolean;
    pid: number;
    protocolVersion: number;
    buildStamp: string;
    dbPath: string;
    port: number;
    uptimeMs: number;
};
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
export interface ContextRequest {
    topics: string[];
    project?: string;
    cwd?: string;
}
export interface TextResponse {
    text: string;
}
export interface RecallRequest {
    project?: string;
    cwd?: string;
    query?: string;
    maxTokens?: number;
}
export interface RecallByQueryRequest {
    project: string | null;
    query: string;
    limit?: number;
    excludeIds?: string[];
}
export interface RecallByQueryResponse {
    markdown: string;
    itemIds: string[];
}
export interface ProjectRequest {
    project?: string;
    cwd?: string;
}
export interface SetInitRequest {
    id: string;
    loadAtInit: boolean;
}
export interface SessionsRequest {
    project?: string;
    status?: string;
}
export interface SearchSessionRequest {
    sessionId: string;
    query: string;
    maxMatches?: number;
}
export interface DiagnosticsRequest {
    type?: string;
}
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
}
export interface RememberBatchItem {
    title: string;
    content: string;
    scope?: 'global' | 'shared' | 'project';
    memoryType?: MemoryType;
    tags?: string[];
    confidence?: number;
    loadAtInit?: boolean;
    project?: string;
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
export interface VerifyRequest {
    id: string;
}
export interface FeedbackRequest {
    id: string;
    helped: boolean;
}
export type ConsolidateRequest = Record<string, never>;
export type ConsolidateResponse = ConsolidateResult & TextResponse;
export interface DistillRequest {
    project?: string;
    cwd?: string;
    limit?: number;
    dryRun?: boolean;
    since?: string;
}
export type DistillResponse = DistillResult & TextResponse;
export interface CrossrefRequest {
    query: string;
    project?: string;
    cwd?: string;
    limit?: number;
}
export interface CrossrefResponse {
    entries: CrossrefEntry[];
}
export interface PromotionsRequest {
    project?: string;
    cwd?: string;
    target?: 'adr' | 'ddr' | 'best_practice' | 'recipe' | 'note';
}
export interface PromotionsResponse {
    rows: PromotionCandidate[];
}
export interface MarkPromotedRequest {
    id: string;
    artifactRef: string;
}
export type StatsRequest = Record<string, never>;
export type DaemonErrorCode = 'unauthorized' | 'bad_request' | 'not_found' | 'method_not_allowed' | 'payload_too_large' | 'internal';
export type DaemonErrorBody = {
    error: string;
    code: DaemonErrorCode;
};
//# sourceMappingURL=daemon-protocol.d.ts.map