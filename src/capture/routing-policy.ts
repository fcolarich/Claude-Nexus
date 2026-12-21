import type { MemoryType } from '../core/types.js';

/**
 * Single source of truth for what a finding is and where it goes. The extractor
 * prompt, the generated POLICY.md read by working agents and the archivist, and
 * the inbox folder layout are all rendered from this table.
 */

export type KindClass = 'route' | 'memory';

export interface KindDef {
	kind: string;
	class: KindClass;
	/** Folder under the inbox root; `<repo>` is replaced by the repo directory name. Route kinds only. */
	inbox?: string;
	/** memory_type values the extractor may pair with this kind. Memory kinds only. */
	memoryTypes?: MemoryType[];
	/** What belongs here, as shown to the model and to agents. */
	description: string;
	/** Where it ends up. */
	destination: string;
}

export const KINDS: KindDef[] = [
	{
		kind: 'unity-knowledge', class: 'route', inbox: 'UnityKB',
		description: 'A technique, API behavior, asset or editor behavior that holds in any Unity project, not only this one.',
		destination: 'Unity knowledge base: a Recipe when there is worked code or an approach, otherwise an observed Best Practice.',
	},
	{
		kind: 'project-rule', class: 'route', inbox: '<repo>/rules',
		description: 'A rule for working in this project: how files are handled or formatted, workflow steps, where information lives.',
		destination: "The project's _documents/project-rules.md with a pointer line in CLAUDE.md; a one-line critical rule goes into CLAUDE.md itself.",
	},
	{
		kind: 'bug', class: 'route', inbox: '<repo>/bugs',
		description: 'A bug found while working that was not fixed in this session.',
		destination: "The project's bug tracker (add-bug).",
	},
	{
		kind: 'feature', class: 'route', inbox: '<repo>/features',
		description: 'A planned or deferred feature or improvement that is not built yet.',
		destination: "The project's features documents (add-feature).",
	},
	{
		kind: 'architecture', class: 'route', inbox: '<repo>/architecture',
		description: 'A structural or technical decision with its reason, not yet recorded as an ADR.',
		destination: 'An ADR (add-adr).',
	},
	{
		kind: 'design', class: 'route', inbox: '<repo>/design',
		description: 'A design decision (UX, API shape, data model, naming, game mechanic) with its reason, not yet recorded as a DDR.',
		destination: 'A DDR (add-ddr).',
	},
	{
		kind: 'gotcha', class: 'memory', memoryTypes: ['insight', 'tool_quirk', 'convention'],
		description: "A non-obvious fact about how this project's systems, assets or tools behave that will bite again and cannot be read from the code.",
		destination: 'Memory, project scope.',
	},
	{
		kind: 'preference', class: 'memory', memoryTypes: ['preference', 'correction'],
		description: 'How the user wants work done, or an explicit correction of the assistant. Global scope when it applies everywhere.',
		destination: 'Memory.',
	},
	{
		kind: 'dead-end', class: 'memory', memoryTypes: ['failure'],
		description: 'An approach that was tried and failed, with the reason, so it is not tried again.',
		destination: 'Memory, project scope.',
	},
	{
		kind: 'tool-quirk', class: 'memory', memoryTypes: ['tool_quirk'],
		description: 'Surprising behavior of a CLI, MCP server, developer tool or the OS that applies across projects. Not Unity itself: Editor, engine, package or Unity API behavior is unity-knowledge.',
		destination: 'Memory, global scope.',
	},
];

export const ROUTE_KINDS = KINDS.filter((k) => k.class === 'route').map((k) => k.kind);
export const MEMORY_KINDS = KINDS.filter((k) => k.class === 'memory').map((k) => k.kind);

export function kindDef(kind: string): KindDef | undefined {
	return KINDS.find((k) => k.kind === kind);
}

export function isRouteKind(kind: string): boolean {
	return kindDef(kind)?.class === 'route';
}

/** Folder (relative to the inbox root) for a route kind in a given repo. */
export function inboxFolder(kind: string, repoName: string): string | null {
	const def = kindDef(kind);
	if (!def?.inbox) return null;
	return def.inbox.replace('<repo>', repoName);
}

/** True when the extractor's (kind, memory_type) pair is allowed. Route kinds carry no memory_type. */
export function validPair(kind: string, memoryType: string | undefined): boolean {
	const def = kindDef(kind);
	if (!def) return false;
	if (def.class === 'route') return true;
	return !!memoryType && (def.memoryTypes as string[]).includes(memoryType);
}

export const DECISION_ORDER: string[] = [
	'Already stated in the "Existing destinations" list given with the transcript, or already filed earlier in this session (a write into an _Inboxes folder or an add-* skill call): DROP. This includes a preference or correction the user stated that a rule in that list already covers (including the global rules): following a rule is not a new finding.',
	'Transient: a bug that was fixed in the session, a fix or change made in the session and the reasoning behind it (the commit records it), a one-off decision, an outdated fact, session narration, how a documented command works, an instruction that only applies to one test or experiment, a count or status of memories, rows, files or other data ("3,110 memories have no claims" is a snapshot that drifts, not a finding; a defect in the code behind it is): DROP. Exception: a correction of how the assistant should behave is a preference; keep it even when the answer it corrected was replaced.',
	'Useful in any Unity project, not only this one: unity-knowledge. This includes the behavior of the Unity Editor, engine, packages or Unity API even when it surfaced through a tool (Play mode blocks compilation, eval fails against a backgrounded Editor, AssetDatabase.FindAssets name filter is a substring match, run_csharp interpreter limits inside the Editor): that is unity-knowledge, never tool-quirk. Check this before dropping a fact as general knowledge.',
	'General or book-derived knowledge that is not about this user\'s code, tools or preferences: DROP.',
	'An unfixed bug, a planned feature, a structural decision or a design decision not already recorded: bug, feature, architecture or design. A problem in the user\'s own tool, skill or plugin is a bug or feature for that tool\'s repo. In Unity work, look actively for UnityDriver gaps: an Editor task done by hand, through raw C# or a workaround because the driver had no command for it, a driver call that failed, hung or needed retries, or a check the driver could have made: feature (bug when an existing command misbehaves), title starting "UnityDriver:", body naming the task and what the driver should offer.',
	'A rule for working in this project (file handling, formatting, workflow, where information lives): project-rule.',
	'Otherwise keep it as a memory only if it will bite again and stays true after the work is done: gotcha, preference, dead-end or tool-quirk. Behavior of a CLI, MCP server, developer tool or the OS, outside Unity, is a tool-quirk. The troubleshooting trail of one specific error, or a fact true only of one feature\'s current implementation, is too specific: DROP.',
	'Unsure it is worth keeping: KEEP it as a memory (or route it when it fits a route kind); being unsure is never a reason to drop. Unsure between route kinds: pick the most specific one.',
];

export const NEVER_RECORD_RULE = 'Never record the session\'s environment (OS, shell, working directory, model name or knowledge cutoff), the user\'s identity or contact details, or a summary of what the session did. Record only the durable fact itself.';

function kindLines(): string {
	return KINDS.map((k) => {
		const extra = k.class === 'memory' ? ` memory_type: ${(k.memoryTypes ?? []).join(' | ')}.` : '';
		return `- ${k.kind} (${k.class}): ${k.description}${extra}`;
	}).join('\n');
}

/** The classification rules embedded in the extractor system prompt. */
export function renderPromptSection(): string {
	return `Every finding gets a kind. Route kinds are filed into project documents later, memory kinds are stored as memories.

${kindLines()}

Decide in this order and stop at the first rule that applies:
${DECISION_ORDER.map((d, i) => `${i + 1}. ${d}`).join('\n')}

${NEVER_RECORD_RULE}

Dropped findings are simply left out of the output.`;
}

/** POLICY.md: what working agents and the archivist read. */
export function renderPolicyMarkdown(): string {
	const rows = KINDS.map((k) => `| ${k.kind} | ${k.class} | ${k.inbox ?? 'n/a'} | ${k.destination} |`).join('\n');
	return `# Memory routing policy

Generated from src/capture/routing-policy.ts. Do not edit by hand.

A finding is anything worth keeping that you learn while working. Decide where it goes with the order below, then either write an inbox entry (route kinds) or call nexus_remember (memory kinds). Inbox root: C:\\Fran\\_Inboxes.

## Kinds

| kind | class | inbox folder | destination |
|---|---|---|---|
${rows}

${KINDS.map((k) => `- **${k.kind}**: ${k.description}`).join('\n')}

## Decision order

${DECISION_ORDER.map((d, i) => `${i + 1}. ${d}`).join('\n')}

${NEVER_RECORD_RULE}

## Writing an inbox entry

One markdown file per finding in the folder for its kind, named \`<slug>-<random6>.md\`. Write it directly; the archivist only reads entries that have been untouched for 5 minutes. Frontmatter:

\`\`\`
---
kind: bug
repo: <repo directory name>
repo_path: <absolute path of the repo root>
project_slug: <nexus project slug>
session_id: <session id, if known>
source: agent
created: <ISO timestamp>
title: <short noun phrase>
---
<the finding: terse, with the evidence that supports it>
\`\`\`

unity-knowledge entries also carry \`unity_version\`. Fixed a bug you filed? Close it with update-bug.
`;
}
