import type { IncomingMessage } from 'node:http';
/**
 * Reads the token file, returning null when absent/unreadable/malformed.
 * Never throws — a missing token dir/file is the normal cold-start case.
 */
export declare function readToken(nexusDir: string): string | null;
/**
 * Creates the token file if absent (or if the existing one is empty,
 * whitespace-only, or not 64 hex chars — treated as absent and regenerated,
 * since a zero-length token comparing equal to a zero-length header would be
 * an auth bypass), then returns the token.
 *
 * Write-then-rename is atomic so a concurrent reader never sees a
 * half-written token; if the rename loses a race to another process doing
 * the same thing, re-read the winner's file and return that instead of
 * throwing.
 */
export declare function ensureToken(nexusDir: string): string;
/**
 * Authorization gate for every route except /health.
 *
 * - Any request carrying an Origin header is rejected outright, before any
 *   token comparison — kills the browser/DNS-rebinding vector and avoids a
 *   timing oracle on the token for browser-originated requests.
 * - Missing header, empty header, or an empty configured token => false.
 * - Length-checked before crypto.timingSafeEqual (it throws on unequal-length
 *   buffers), then compared in constant time.
 *
 * Never throws.
 */
export declare function isAuthorized(req: IncomingMessage, token: string): boolean;
//# sourceMappingURL=daemon-auth.d.ts.map