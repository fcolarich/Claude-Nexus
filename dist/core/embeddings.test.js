import { describe, it, expect, vi, afterEach } from 'vitest';
import { generateEmbedding, EMBED_INPUT_MAX_CHARS } from './embeddings.js';
describe('EMBED_INPUT_MAX_CHARS', () => {
    it('is exported with the gated value (1402 = HEADER_MAX_CHARS 200 + "\\n\\n" 2 + BODY_MAX_CHARS 1200, memories.ts)', () => {
        expect(EMBED_INPUT_MAX_CHARS).toBe(1402);
    });
});
describe('generateEmbedding truncation', () => {
    const originalFetch = global.fetch;
    afterEach(() => {
        global.fetch = originalFetch;
        vi.restoreAllMocks();
    });
    function mockFetchOk() {
        const fetchMock = vi.fn().mockResolvedValue({
            ok: true,
            json: async () => ({ object: 'list', data: [{ embedding: [0.1, 0.2, 0.3] }] }),
        });
        global.fetch = fetchMock;
        return fetchMock;
    }
    function bodyInput(fetchMock) {
        const [, init] = fetchMock.mock.calls[0];
        const body = JSON.parse(init.body);
        return body.input;
    }
    it('truncates a string longer than the cap to exactly EMBED_INPUT_MAX_CHARS', async () => {
        const fetchMock = mockFetchOk();
        const longText = 'x'.repeat(EMBED_INPUT_MAX_CHARS + 500);
        const result = await generateEmbedding(longText);
        expect(result).not.toBeNull();
        expect(bodyInput(fetchMock)).toHaveLength(EMBED_INPUT_MAX_CHARS);
    });
    it('passes a shorter string through unmodified', async () => {
        const fetchMock = mockFetchOk();
        const shortText = 'hello world';
        const result = await generateEmbedding(shortText);
        expect(result).not.toBeNull();
        expect(bodyInput(fetchMock)).toBe(shortText);
    });
});
//# sourceMappingURL=embeddings.test.js.map