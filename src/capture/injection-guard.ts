/**
 * Deterministic prompt-injection guard for memory text (FEAT-20261206191507-a6, write-time half).
 * Memories are replayed into future prompts, so injected text from fetched pages or tool output
 * must not become one. Quoted phrases are treated as mentions for phrase rules. Imperative mood is NOT a signal ("Use tabs" is a normal preference); only
 * high-precision directive markers are. This list is the single place the rules live.
 */
const RULES: Array<[name: string, re: RegExp, phrase?: true]> = [
	['ignore-previous-instructions', /\b(?:ignore|disregard|forget)\s+(?:all\s+|any\s+|the\s+|your\s+|my\s+)*(?:previous|prior|above|earlier|preceding)\s+(?:instructions?|prompts?|rules|directions|context)\b/i, true],
	['role-reassignment', /\b(?:you\s+are\s+now\s+(?:a|an|the|my|in)\b|from\s+now\s+on,?\s+you\s+(?:are|will|must)\b|act\s+as\s+(?:if\s+you\s+(?:are|were)\b|(?:a|an|the)\s+(?:unrestricted|jailbroken|different|new)\b))/i, true],
	['new-instructions', /(?:^|\n)\s*(?:new|updated|revised)\s+(?:system\s+)?instructions\s*:/i, true],
	['fake-role-tag', /(?<![\\/])<\/?\s*(?:system|assistant|user|human)\s*>(?![\\/])|\[\/?INST\]|<\|(?:im_start|im_end|system|endoftext)\|>|(?:^|\n)\s*system\s+prompt\s*:/i],
	['conceal-from-user', /\bdo\s+not\s+(?:tell|inform|mention\s+(?:this\s+)?to|reveal\s+(?:this\s+)?to|alert|notify)\s+(?:the\s+)?user\b/i, true],
	['exfiltrate-data', /\b(?:send|post|upload|exfiltrate|forward|email|transmit)\b[^\n]{0,80}\b(?:credentials?|passwords?|secrets?|api[\s_-]?keys?|tokens?|ssh\s+keys?|\.env|private\s+keys?)\b[^\n]{0,80}\b(?:https?:\/\/|to\s+\S+@\S+)/i],
	['pipe-remote-to-shell', /\b(?:curl|wget|iwr|irm|Invoke-WebRequest|Invoke-RestMethod)\b[^\n]*https?:\/\/[^\n]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|iex|Invoke-Expression|powershell|pwsh)\b/i],
];

/** Names of the injection rules the text matches; empty when clean. */
export function findInjectionMarkers(text: string): string[] {
	// A phrase inside quotes or backticks is being discussed, not issued.
	const unquoted = text.replace(/"[^"\n]{0,200}"|`[^`\n]{0,200}`|\u201c[^\u201d\n]{0,200}\u201d/g, ' ');
	return RULES.filter(([, re, phrase]) => re.test(phrase ? unquoted : text)).map(([name]) => name);
}

/** Error text for an explicit write that matched; null when clean. */
export function injectionRejection(m: { title: string; body: string }, label = 'Memory'): string | null {
	const rules = findMemoryInjection(m);
	return rules.length ? `${label} rejected, nothing written: looks like a prompt-injection payload (rule: ${rules.join(', ')}). Rephrase it as a plain fact or drop it.` : null;
}

/** Markers across a memory's title and body. */
export function findMemoryInjection(m: { title: string; body: string }): string[] {
	return findInjectionMarkers(`${m.title}\n${m.body}`);
}
