/**
 * Hybrid cross-reference query — merges dense (vector) and sparse (BM25)
 * retrieval over atoms via RRF, annotated with link_type from atom_links.
 * Extracted from mcp/server.ts's nexus_crossref handler so proxy (daemon) and
 * degraded (direct-DB) MCP modes call the same function and cannot drift.
 */
import type Database from 'better-sqlite3';
import type { LinkType } from './types.js';
export interface CrossrefOptions {
    project?: string;
    limit?: number;
}
export interface CrossrefEntry {
    title: string;
    atomType: string;
    linkType: LinkType | null;
    score: number;
    snippet: string;
}
export declare function crossref(db: Database.Database, query: string, opts?: CrossrefOptions): Promise<CrossrefEntry[]>;
//# sourceMappingURL=crossref.d.ts.map