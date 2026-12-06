import { describe, it, expect } from 'vitest';
import { shouldSkipRecall } from './recall-gate.js';

describe('shouldSkipRecall', () => {
	it('skips bare slash commands and slash commands with a token of args', () => {
		expect(shouldSkipRecall('/compact')).toBe('slash_command');
		expect(shouldSkipRecall('/flow-smart-develop:flow-smart-develop')).toBe('slash_command');
		expect(shouldSkipRecall('/write-pr main')).toBe('slash_command');
	});

	it('keeps slash commands that carry real prose', () => {
		expect(shouldSkipRecall('/update-docs and then explain why the dedup gate vetoes merges')).toBeNull();
	});

	it('skips pure acknowledgements and continuations', () => {
		for (const p of ['ok', 'yes do it', 'Continue.', 'go ahead', 'thanks!', 'ok thanks, continue', 'sí, dale', 'lgtm']) {
			expect(shouldSkipRecall(p), p).toBe('acknowledgement');
		}
	});

	it('keeps acknowledgement-prefixed prompts that ask for something', () => {
		expect(shouldSkipRecall('yes commit the changes to claude-nexus')).toBeNull();
		expect(shouldSkipRecall('no')).not.toBe('acknowledgement');
		expect(shouldSkipRecall('ok but why did the distill sweep stall')).toBeNull();
	});

	it('skips prompts with no content words after stopword removal', () => {
		expect(shouldSkipRecall('what is it?')).toBe('no_content_words');
		expect(shouldSkipRecall('?!')).toBe('no_content_words');
		expect(shouldSkipRecall('')).toBe('no_content_words');
	});

	it('skips a pasted stack trace with no question', () => {
		const trace = [
			'at System.Collections.Generic.List`1.get_Item(Int32 index) in List.cs:line 635',
			'at Game.Ramming.HullBuilder.Build(Hull[] hulls) in HullBuilder.cs:line 88',
			'at Game.Ramming.RammingSystem.OnUpdate(ref SystemState state) in RammingSystem.cs:line 41',
			'at Unity.Entities.SystemBase.Update() in SystemBase.cs:line 12',
		].join('\n');
		expect(shouldSkipRecall(trace)).toBe('blob');
	});

	it('skips pasted debug-log output', () => {
		expect(shouldSkipRecall('[RammingDebug] hulls=101 boxes=15057 touchingPairs=31 skipped=0 ctx=0x7f3a elapsed=0.213ms frame=88123 id=4411')).toBe('blob');
	});

	it('keeps a question that accompanies a pasted trace', () => {
		const p = [
			'why does the hull builder throw here and how do we fix it?',
			'at System.Collections.Generic.List`1.get_Item(Int32 index) in List.cs:line 635',
			'at Game.Ramming.HullBuilder.Build(Hull[] hulls) in HullBuilder.cs:line 88',
			'at Game.Ramming.RammingSystem.OnUpdate(ref SystemState state) in RammingSystem.cs:line 41',
		].join('\n');
		expect(shouldSkipRecall(p)).toBeNull();
	});

	it('keeps ordinary prompts, including short and non-English ones', () => {
		expect(shouldSkipRecall('how do I configure the reranker timeout in extraction_models.yaml')).toBeNull();
		expect(shouldSkipRecall('where to save api keys for claude?')).toBeNull();
		expect(shouldSkipRecall('commo hago el pago del modelo 130?')).toBeNull();
		expect(shouldSkipRecall('sfxmissinggameplaysoundsconfig')).toBeNull();
	});
});
