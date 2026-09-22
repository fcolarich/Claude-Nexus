import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import Database from 'better-sqlite3';
import { initializeSchema } from './core/database.js';
import { startDaemon, DaemonListenError } from './daemon-server.js';
let homeDir;
let originalUserProfile;
let originalHome;
let dbs = [];
let handles = [];
beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), 'nexus-single-instance-test-'));
    originalUserProfile = process.env.USERPROFILE;
    originalHome = process.env.HOME;
    process.env.USERPROFILE = homeDir;
    process.env.HOME = homeDir;
    dbs = [];
    handles = [];
});
afterEach(async () => {
    for (const h of handles)
        await h.stop().catch(() => { });
    for (const d of dbs)
        d.close();
    process.env.USERPROFILE = originalUserProfile;
    process.env.HOME = originalHome;
    rmSync(homeDir, { recursive: true, force: true });
});
function freshDb() {
    const db = new Database(':memory:');
    initializeSchema(db);
    dbs.push(db);
    return db;
}
describe('daemon-single-instance', () => {
    it('a second startDaemon on the same fixed port loses with EADDRINUSE while the first keeps serving', async () => {
        const first = await startDaemon({ port: 0 }, { db: freshDb() });
        handles.push(first);
        await expect(startDaemon({ port: first.port }, { db: freshDb() })).rejects.toBeInstanceOf(DaemonListenError);
        // Winner is still alive and serving after the loser's failed attempt.
        const res = await fetch(`http://127.0.0.1:${first.port}/health`);
        expect(res.status).toBe(200);
    });
    it("the loser's failed startDaemon does not close or otherwise disturb the winner's DB handle", async () => {
        const winnerDb = freshDb();
        const first = await startDaemon({ port: 0 }, { db: winnerDb });
        handles.push(first);
        await expect(startDaemon({ port: first.port }, { db: freshDb() })).rejects.toThrow();
        // Winner's DB is still usable.
        expect(() => winnerDb.prepare('SELECT 1').get()).not.toThrow();
    });
});
//# sourceMappingURL=daemon-single-instance.test.js.map