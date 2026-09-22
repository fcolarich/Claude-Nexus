import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import Database from 'better-sqlite3';
import { initializeSchema } from './core/database.js';
import { startDaemon } from './daemon-server.js';
import { readToken } from './daemon-auth.js';
let homeDir;
let originalUserProfile;
let originalHome;
let db;
let handle;
beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), 'nexus-daemon-test-'));
    originalUserProfile = process.env.USERPROFILE;
    originalHome = process.env.HOME;
    process.env.USERPROFILE = homeDir;
    process.env.HOME = homeDir;
    db = new Database(':memory:');
    initializeSchema(db);
});
afterEach(async () => {
    if (handle) {
        await handle.stop();
        handle = undefined;
    }
    db.close();
    process.env.USERPROFILE = originalUserProfile;
    process.env.HOME = originalHome;
    rmSync(homeDir, { recursive: true, force: true });
});
async function tokenFor() {
    return readToken(join(homeDir, '.claude', 'memories')) ?? '';
}
describe('daemon-server', () => {
    it('/health returns 200 unauthenticated with ok, protocolVersion, buildStamp', async () => {
        handle = await startDaemon({ port: 0 }, { db });
        const res = await fetch(`http://127.0.0.1:${handle.port}/health`);
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.ok).toBe(true);
        expect(typeof body.protocolVersion).toBe('number');
        expect(typeof body.buildStamp).toBe('string');
    });
    it('rejects a known route with no token (401)', async () => {
        handle = await startDaemon({ port: 0 }, { db });
        const res = await fetch(`http://127.0.0.1:${handle.port}/stats`, { method: 'POST', body: '{}' });
        expect(res.status).toBe(401);
    });
    it('404s an unknown route regardless of token', async () => {
        handle = await startDaemon({ port: 0 }, { db });
        const res = await fetch(`http://127.0.0.1:${handle.port}/nonexistent`, { method: 'POST' });
        expect(res.status).toBe(404);
    });
    it('/search with a missing query field returns 400', async () => {
        handle = await startDaemon({ port: 0 }, { db });
        const token = await tokenFor();
        const res = await fetch(`http://127.0.0.1:${handle.port}/search`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Nexus-Token': token },
            body: JSON.stringify({}),
        });
        expect(res.status).toBe(400);
    });
    it('/stats returns 200 with authorized token', async () => {
        handle = await startDaemon({ port: 0 }, { db });
        const token = await tokenFor();
        const res = await fetch(`http://127.0.0.1:${handle.port}/stats`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Nexus-Token': token },
            body: '{}',
        });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(typeof body.text).toBe('string');
    });
    it('a second startDaemon on the same port throws DaemonListenError(EADDRINUSE)', async () => {
        handle = await startDaemon({ port: 0 }, { db });
        const db2 = new Database(':memory:');
        initializeSchema(db2);
        try {
            await expect(startDaemon({ port: handle.port }, { db: db2 })).rejects.toMatchObject({
                code: 'EADDRINUSE',
            });
        }
        finally {
            db2.close();
        }
    });
    it('serializes concurrent /consolidate calls — never overlap in time', async () => {
        const calls = [];
        const fakeConsolidate = async () => {
            const start = Date.now();
            await new Promise(r => setTimeout(r, 30));
            const end = Date.now();
            calls.push({ start, end });
            return {
                embedded: 0, merged: 0, pruned: 0, demoted: 0, reinforced: 0,
                contradictionPairsChecked: 0, contradictionsFlagged: 0,
            };
        };
        handle = await startDaemon({ port: 0 }, { db, consolidateMemoriesFn: fakeConsolidate });
        const token = await tokenFor();
        const call = () => fetch(`http://127.0.0.1:${handle.port}/consolidate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Nexus-Token': token },
            body: '{}',
        });
        await Promise.all([call(), call()]);
        expect(calls).toHaveLength(2);
        // Second call's start must be >= first call's end (no overlap), in either order.
        const [a, b] = calls.sort((x, y) => x.start - y.start);
        expect(b.start).toBeGreaterThanOrEqual(a.end);
    });
});
//# sourceMappingURL=daemon-server.test.js.map