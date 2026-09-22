import { describe, it, expect } from 'vitest';
import { ROUTES, DAEMON_PROTOCOL_VERSION } from './daemon-protocol.js';
describe('daemon-protocol', () => {
    it('has no duplicate route paths', () => {
        const paths = Object.values(ROUTES);
        expect(new Set(paths).size).toBe(paths.length);
    });
    it('reserves /health for liveness only, distinct from /diagnostics', () => {
        expect(ROUTES.health).toBe('/health');
        expect(ROUTES.diagnostics).toBe('/diagnostics');
        expect(ROUTES.health).not.toBe(ROUTES.diagnostics);
    });
    it('exports a positive protocol version', () => {
        expect(DAEMON_PROTOCOL_VERSION).toBeGreaterThan(0);
    });
    it('does not route nexus_reindex or nexus_backfill (both stay inline)', () => {
        const paths = Object.values(ROUTES);
        expect(paths).not.toContain('/reindex');
        expect(paths).not.toContain('/backfill');
        expect(paths).not.toContain('/reflect');
    });
});
//# sourceMappingURL=daemon-protocol.test.js.map