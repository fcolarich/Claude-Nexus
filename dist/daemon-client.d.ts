import { spawn as nodeSpawn } from 'node:child_process';
import type { NexusConfig } from './core/config.js';
import { type HealthResponse, type SearchRequest, type SearchResponse, type ContextRequest, type RecallRequest, type RecallByQueryRequest, type RecallByQueryResponse, type ProjectRequest, type SetInitRequest, type SessionsRequest, type SearchSessionRequest, type DiagnosticsRequest, type RememberRequest, type RememberBatchRequest, type VerifyRequest, type FeedbackRequest, type DistillRequest, type ConsolidateResponse, type DistillResponse, type CrossrefRequest, type CrossrefResponse, type PromotionsRequest, type PromotionsResponse, type MarkPromotedRequest, type DaemonErrorCode } from './daemon-protocol.js';
export declare class DaemonHttpError extends Error {
    code: DaemonErrorCode;
    status: number;
    constructor(message: string, code: DaemonErrorCode, status: number);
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
declare function readDaemonRecord(dir: string): DaemonRecord | null;
export { readDaemonRecord };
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
export interface EnsureDaemonReadyDeps {
    spawnFn?: typeof nodeSpawn;
    autoSpawn?: boolean;
}
export declare function ensureDaemonReady(cfg: NexusConfig, deps?: EnsureDaemonReadyDeps): Promise<DaemonClient | null>;
/**
 * Wraps a per-route DaemonClient call: on a transport-class failure mid-call
 * (daemon died after ensureDaemonReady succeeded earlier this session), mark
 * the daemon dead for the cooldown window and rethrow so the caller degrades
 * for this call — matching ensureDaemonReady's cooldown so later calls in
 * the same window skip straight to degraded instead of paying a retry tax.
 */
export declare function callOrMarkDead<T>(fn: () => Promise<T>): Promise<T>;
export declare function __resetDeadCooldownForTests(): void;
//# sourceMappingURL=daemon-client.d.ts.map