/**
 * Shared MCP response formatters. Both the daemon-proxy path (structured
 * data from the daemon) and the degraded direct-DB path call these same
 * functions, so their rendered text is guaranteed identical — never
 * duplicate markdown-building logic inline in a tool handler.
 */
import type { hybridSearch, hybridSearchMemories } from '../core/search.js';
import type { CrossrefEntry } from '../core/crossref.js';
import type { PromotionCandidate } from '../core/promotions.js';
type AtomResult = Awaited<ReturnType<typeof hybridSearch>>[number];
type MemoryResult = Awaited<ReturnType<typeof hybridSearchMemories>>[number];
export declare function formatSearchResults(atomResults: AtomResult[], memResults: MemoryResult[]): string;
export declare function formatCrossrefResults(entries: CrossrefEntry[]): string;
export declare function formatPromotionCandidates(rows: PromotionCandidate[]): string;
export {};
//# sourceMappingURL=format.d.ts.map