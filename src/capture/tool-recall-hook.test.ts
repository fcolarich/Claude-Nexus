import { describe, it, expect } from 'vitest';
import { responseText, parseMemoryIds } from './tool-recall-hook.js';

describe('tool-recall-hook parsing', () => {
	const text = '### [convention] Tabs\n_Confidence: 90% | stable | id 6b23b681cd8a7c25_\n\n## [insight] X\n_id 2eb9e319a81c1be5_\nbody mentions id deadbeef (too short)';

	it('reads a plain string, an MCP content array, and a wrapped content object', () => {
		expect(responseText(text)).toBe(text);
		expect(responseText([{ type: 'text', text }])).toBe(text);
		expect(responseText({ content: [{ type: 'text', text }, { type: 'image' }] })).toBe(`${text}\n`);
		expect(responseText(undefined)).toBe('');
	});

	it('extracts 16-hex memory ids from search and recall formats, deduped', () => {
		expect(parseMemoryIds(text + text)).toEqual(['6b23b681cd8a7c25', '2eb9e319a81c1be5']);
	});
});
