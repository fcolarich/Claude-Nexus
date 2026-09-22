import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { ensureToken, readToken, isAuthorized } from './daemon-auth.js';
function fakeReq(headers) {
    return { headers };
}
let dir;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'nexus-auth-test-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });
describe('ensureToken / readToken', () => {
    it('creates a 64-hex-char token file', () => {
        const token = ensureToken(dir);
        expect(token).toMatch(/^[0-9a-f]{64}$/);
        expect(readToken(dir)).toBe(token);
    });
    it('is idempotent — a second call returns the same token', () => {
        const first = ensureToken(dir);
        const second = ensureToken(dir);
        expect(second).toBe(first);
    });
    it('regenerates when the existing token file is empty', () => {
        ensureToken(dir);
        writeFileSync(join(dir, 'daemon-token'), '');
        const regenerated = ensureToken(dir);
        expect(regenerated).toMatch(/^[0-9a-f]{64}$/);
    });
    it('readToken returns null for a missing dir', () => {
        expect(readToken(join(dir, 'nonexistent'))).toBeNull();
    });
    it('readToken returns null for a malformed token file', () => {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'daemon-token'), 'not-hex-and-wrong-length');
        expect(readToken(dir)).toBeNull();
    });
});
describe('isAuthorized', () => {
    const token = 'a'.repeat(64);
    it('rejects a request with no token header', () => {
        expect(isAuthorized(fakeReq({}), token)).toBe(false);
    });
    it('rejects a request with an empty configured token', () => {
        expect(isAuthorized(fakeReq({ 'x-nexus-token': token }), '')).toBe(false);
    });
    it('rejects any request carrying an Origin header, even with a valid token', () => {
        expect(isAuthorized(fakeReq({ 'x-nexus-token': token, origin: 'http://evil.example' }), token)).toBe(false);
    });
    it('accepts a request with a matching token', () => {
        expect(isAuthorized(fakeReq({ 'x-nexus-token': token }), token)).toBe(true);
    });
    it('rejects a request with a mismatched token', () => {
        expect(isAuthorized(fakeReq({ 'x-nexus-token': 'b'.repeat(64) }), token)).toBe(false);
    });
    it('rejects a token of different length without throwing', () => {
        expect(isAuthorized(fakeReq({ 'x-nexus-token': 'short' }), token)).toBe(false);
    });
});
//# sourceMappingURL=daemon-auth.test.js.map