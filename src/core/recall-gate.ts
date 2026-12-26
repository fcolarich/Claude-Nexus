/**
 * Retrieval gate (FEAT-20261020215347-30): a deterministic pre-check, run in the
 * UserPromptSubmit hook before any embedding or daemon call, that says "this prompt needs no
 * injected memory". Pure: no LLM, no network, no config reads.
 *
 * Each rule is a separate named entry so scripts/measure-recall-gate.mjs can count, per rule,
 * how many judged recall events (helped vs not) it would have suppressed.
 */

export type RecallGateReason = 'slash_command' | 'acknowledgement' | 'blob' | 'no_content_words';

const STOPWORDS = new Set((
	'a an the and or but if then else so of to in on at by for with from as is are was were be been am do does did ' +
	'have has had it its this that these those i you he she we they me my your our their them us what which who how ' +
	'why when where can could would should will shall may might must not no yes ok okay just also too very more ' +
	'some any all there here than about into out up down over again now please let lets let\'s ' +
	// Spanish (the user writes both)
	'el la los las un una unos unas y o pero si de del al en con por para que es son fue ser como lo le se me te ' +
	'mi tu su nos si no ya muy mas'
).split(/\s+/));

// Whole-prompt acknowledgements and continuations. "no" is deliberately absent: a bare "no"
// is usually a correction that follows a memory-relevant turn.
const ACK_WORDS = new Set((
	'ok okay k yes yeah yep yup y sure do it go ahead continue proceed carry on thanks thank you thx ty great good ' +
	'nice perfect cool please sounds looks like lgtm done next again then now and lets let\'s that works got fine ' +
	'right correct exactly sgtm ' +
	'si sí dale vale gracias adelante continua continúa listo bien hazlo perfecto genial'
).split(/\s+/));

const wordsOf = (s: string): string[] =>
	s.toLowerCase().replace(/[^\p{L}\p{N}'\s]/gu, ' ').split(/\s+/).filter(Boolean);

function slashCommand(prompt: string): boolean {
	const m = /^\/[\w:.-]+(?:\s+([\s\S]*))?$/.exec(prompt);
	if (!m) return false;
	// "/write-pr" or "/compact" alone, or with a token or two of arguments: the command text is
	// the whole prompt. Longer arguments are real prose and fall through.
	return wordsOf(m[1] ?? '').length <= 2;
}

function acknowledgement(prompt: string): boolean {
	const w = wordsOf(prompt);
	return w.length > 0 && w.length <= 8 && w.every(x => ACK_WORDS.has(x));
}

// A token is "natural" when it is a plain alphabetic word, optionally with trailing punctuation.
const NATURAL = /^[\p{L}][\p{L}']*[.,;:!?)"]*$/u;

/**
 * Pasted stack trace / code / log with no accompanying question. A line counts as prose when
 * most of its tokens are plain words; the prompt is a blob when fewer than 4 words of prose
 * exist anywhere (so "why does this fail? <trace>" is never gated).
 */
function blob(prompt: string): boolean {
	const tokens = prompt.split(/\s+/).filter(Boolean);
	if (tokens.length < 8) return false;
	// Stopwords don't count here: "at X in Y" trace glue is plain English but not prose.
	const plain = (x: string) => NATURAL.test(x) && !STOPWORDS.has(x.toLowerCase().replace(/[^\p{L}']/gu, ''));
	if (tokens.filter(plain).length / tokens.length >= 0.3) return false;
	let proseWords = 0;
	for (const line of prompt.split('\n')) {
		const t = line.split(/\s+/).filter(Boolean);
		if (t.length === 0) continue;
		const natural = t.filter(x => NATURAL.test(x)).length;
		if (natural >= 2 && natural / t.length >= 0.6) proseWords += natural;
	}
	return proseWords < 4;
}

function noContentWords(prompt: string): boolean {
	return !wordsOf(prompt).some(w => w.length >= 3 && !STOPWORDS.has(w));
}

export const RECALL_GATE_RULES: ReadonlyArray<readonly [RecallGateReason, (prompt: string) => boolean]> = [
	['slash_command', slashCommand],
	['acknowledgement', acknowledgement],
	['blob', blob],
	['no_content_words', noContentWords],
];

/** Reason recall should be skipped for this prompt, or null to proceed. */
export function shouldSkipRecall(prompt: string): RecallGateReason | null {
	const p = prompt.trim();
	if (!p) return 'no_content_words';
	for (const [reason, test] of RECALL_GATE_RULES) if (test(p)) return reason;
	return null;
}

/**
 * A prompt no person typed: a background-task notification or a message from another session.
 * Always skipped, whatever recall.gate says: measured 2026-12-25 on 5056 injected memories, these
 * caused half of all injections and Claude used 0.5% / 1.6% of them, against 6.5% for typed prompts.
 * Anchored at the start, so a typed prompt that quotes one of these tags still recalls.
 */
export function isMachineMessage(prompt: string): boolean {
	return /^\s*(?:Another Claude session sent a message:\s*)?<(?:task-notification|cross-session-message|agent-message|side-sessions-event)\b/.test(prompt);
}
