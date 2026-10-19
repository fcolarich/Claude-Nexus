import { describe, it, expect } from 'vitest';
import { extractLinks } from './parser.js';

describe('extractLinks', () => {
	it('keeps local file links', () => {
		expect(extractLinks('see [a](notes/a.md) and [b](../b.md#x)')).toEqual(['notes/a.md', '../b.md#x']);
	});

	it('skips http, anchors and mailto', () => {
		expect(extractLinks('[a](https://x.io) [b](#top) [c](mailto:a@b.c)')).toEqual([]);
	});

	it('skips link syntax inside inline code and fenced blocks', () => {
		const body = 'Format: `[text](file.md)`\n```\n[x](real/looking/path.md)\n```\nreal [y](y.md)';
		expect(extractLinks(body)).toEqual(['y.md']);
	});

	it('skips placeholder targets with no dot or slash', () => {
		expect(extractLinks('[label](path) [l](url) [k](k.md)')).toEqual(['k.md']);
	});
});
