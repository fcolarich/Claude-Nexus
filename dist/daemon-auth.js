// Daemon access control. Pure fs + crypto — no HTTP, no DB.
//
// ensureToken/readToken manage ~/.claude/memories/daemon-token (32 random
// bytes, hex, 0600 best-effort). isAuthorized gates every daemon route
// except /health. Direct port of uber-db's src/daemon-auth.ts, adapted to
// this project's token dir and header name.
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
const TOKEN_FILENAME = 'daemon-token';
const TOKEN_HEX_LEN = 64; // 32 bytes rendered hex
function tokenPath(nexusDir) {
    return path.join(nexusDir, TOKEN_FILENAME);
}
function isValidToken(raw) {
    const trimmed = raw.trim();
    return trimmed.length === TOKEN_HEX_LEN && /^[0-9a-f]+$/i.test(trimmed);
}
/**
 * Reads the token file, returning null when absent/unreadable/malformed.
 * Never throws — a missing token dir/file is the normal cold-start case.
 */
export function readToken(nexusDir) {
    try {
        const raw = fs.readFileSync(tokenPath(nexusDir), 'utf-8');
        const trimmed = raw.trim();
        return isValidToken(trimmed) ? trimmed : null;
    }
    catch {
        return null;
    }
}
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
export function ensureToken(nexusDir) {
    const existing = readToken(nexusDir);
    if (existing !== null)
        return existing;
    fs.mkdirSync(nexusDir, { recursive: true });
    const token = crypto.randomBytes(32).toString('hex');
    const finalPath = tokenPath(nexusDir);
    const tmpPath = path.join(nexusDir, `.${TOKEN_FILENAME}.tmp-${process.pid}-${Date.now()}`);
    fs.writeFileSync(tmpPath, token, { encoding: 'utf-8', mode: 0o600 });
    try {
        fs.chmodSync(tmpPath, 0o600);
    }
    catch {
        // Best-effort on Windows/exotic filesystems — never block startup.
    }
    try {
        fs.renameSync(tmpPath, finalPath);
    }
    catch {
        // Lost the race (another process's rename already landed, or ours failed
        // for another reason) — clean up our temp file and defer to whatever is
        // actually on disk now.
        try {
            fs.unlinkSync(tmpPath);
        }
        catch { /* already gone */ }
    }
    // Re-read regardless of which branch above ran: this is both the
    // rename-race resolution and the correctness check that what's on disk now
    // is actually valid.
    const winner = readToken(nexusDir);
    if (winner !== null)
        return winner;
    // Extremely unlikely (rename succeeded but the file is unreadable/invalid
    // moments later) — fall back to the token we generated so the caller still
    // gets a usable value this call.
    return token;
}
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
export function isAuthorized(req, token) {
    if (req.headers.origin !== undefined)
        return false;
    if (!token)
        return false;
    const header = req.headers['x-nexus-token'];
    const presented = Array.isArray(header) ? header[0] : header;
    if (!presented)
        return false;
    const tokenBuf = Buffer.from(token, 'utf-8');
    const presentedBuf = Buffer.from(presented, 'utf-8');
    if (tokenBuf.length !== presentedBuf.length)
        return false;
    try {
        return crypto.timingSafeEqual(tokenBuf, presentedBuf);
    }
    catch {
        return false;
    }
}
//# sourceMappingURL=daemon-auth.js.map