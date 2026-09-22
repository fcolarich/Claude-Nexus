/**
 * Promotion-candidate query — memories flagged for promotion to an external
 * artifact (ADR, DDR, best-practice, recipe, note). Extracted from
 * mcp/server.ts's nexus_promotions handler so proxy (daemon) and degraded
 * (direct-DB) MCP modes call the same function and cannot drift.
 */
import type Database from 'better-sqlite3';
export interface PromotionCandidate {
    id: string;
    title: string;
    body: string;
    confidence: number;
    sourceSessionId: string | null;
    promotionTarget: string;
}
export declare function getPromotionCandidates(db: Database.Database, opts?: {
    project?: string;
    target?: string;
}): PromotionCandidate[];
//# sourceMappingURL=promotions.d.ts.map