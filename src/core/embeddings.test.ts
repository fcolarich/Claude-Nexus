import { describe, it, expect, vi, afterEach } from 'vitest';
import { generateEmbedding, generateQueryEmbedding, EMBED_INPUT_MAX_CHARS } from './embeddings.js';
import { getNexusConfig } from './config.js';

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
		global.fetch = fetchMock as unknown as typeof fetch;
		return fetchMock;
	}

	function bodyInput(fetchMock: ReturnType<typeof vi.fn>): string {
		const [, init] = fetchMock.mock.calls[0];
		const body = JSON.parse((init as RequestInit).body as string);
		return body.input as string;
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

describe('generateEmbedding errors', () => {
	it('shortens an input over the token limit and sends it again at once', async () => {
		const originalFetch = global.fetch;
		const sent: string[] = [];
		// llama-server's own answer; here every character is one token.
		global.fetch = (async (_url: unknown, init: RequestInit) => {
			const { input } = JSON.parse(init.body as string) as { input: string };
			sent.push(input);
			return input.length > 512
				? new Response(JSON.stringify({ error: { code: 500, message: `input (${input.length} tokens) is too large to process. increase the physical batch size (current batch size: 512)`, type: 'server_error' } }), { status: 500 })
				: new Response(JSON.stringify({ data: [{ embedding: [0.1] }] }));
		}) as unknown as typeof fetch;
		try {
			expect(await generateEmbedding('7'.repeat(1269))).not.toBeNull();
			expect(sent.map(s => s.length)).toEqual([1269, 486]);
		} finally {
			global.fetch = originalFetch;
		}
	});

	it('logs the status, input length and start of the server answer', async () => {
		const originalFetch = global.fetch;
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		global.fetch = vi.fn().mockResolvedValue(new Response('{"error":\n "input is too large"}', { status: 400 })) as unknown as typeof fetch;
		try {
			expect(await generateEmbedding('hello')).toBeNull();
			expect(warn.mock.calls[0][0]).toContain('returned HTTP 400 for 5 chars: {"error": "input is too large"}');
		} finally {
			global.fetch = originalFetch;
			warn.mockRestore();
		}
	});
});

describe('generateQueryEmbedding', () => {
	const originalFetch = global.fetch;
	const originalPrefix = getNexusConfig().embedding.query_prefix;

	afterEach(() => {
		global.fetch = originalFetch;
		getNexusConfig().embedding.query_prefix = originalPrefix;
	});

	async function sentInput(text: string): Promise<string> {
		const fetchMock = vi.fn().mockResolvedValue({
			ok: true,
			json: async () => ({ object: 'list', data: [{ embedding: [0.1] }] }),
		});
		global.fetch = fetchMock as unknown as typeof fetch;
		await generateQueryEmbedding(text);
		return JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string).input;
	}

	it('sends the query unchanged when the prefix is empty', async () => {
		getNexusConfig().embedding.query_prefix = '';
		expect(await sentInput('hello')).toBe('hello');
	});

	it('prepends the configured prefix', async () => {
		getNexusConfig().embedding.query_prefix = 'Q: ';
		expect(await sentInput('hello')).toBe('Q: hello');
	});

	it('trims the query, not the prefix, to keep the combined string at the cap', async () => {
		const prefix = 'Represent this sentence for searching relevant passages: ';
		getNexusConfig().embedding.query_prefix = prefix;
		const input = await sentInput('x'.repeat(EMBED_INPUT_MAX_CHARS + 500));
		expect(input).toHaveLength(EMBED_INPUT_MAX_CHARS);
		expect(input.startsWith(prefix)).toBe(true);
	});
});
