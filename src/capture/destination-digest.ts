import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { getNexusConfig } from '../core/config.js';
import { safeSegment } from './inbox.js';

/**
 * What the destinations already say, handed to the extractor so it can apply the
 * "already recorded" rule. Every section has its own character budget (highest
 * priority first); any filesystem error degrades that section to nothing.
 */

export interface DigestOpts {
	inboxRoot?: string;
	globalClaudeMd?: string;
}

const BUDGET = { globalRules: 700, rules: 1200, bugs: 800, inbox: 600, decisions: 1000, features: 400 };
const LINE_MAX = 160;

const clip = (s: string, n = LINE_MAX) => (s.length > n ? `${s.slice(0, n - 3)}...` : s);

/** Whole lines up to the budget, in the order given. */
function take(lines: string[], budget: number): string[] {
	const out: string[] = [];
	let used = 0;
	for (const l of lines) {
		if (used + l.length + 1 > budget) break;
		out.push(l);
		used += l.length + 1;
	}
	return out;
}

interface Doc { id: string; title: string; status?: string; file: string }

/** id/title/status from the frontmatter our add-* writers produce; legacy files fall back to the `# ` heading and the filename. */
function readDoc(path: string, file: string): Doc | null {
	let head: string;
	try { head = readFileSync(path, 'utf8').slice(0, 4000).replace(/\r\n/g, '\n'); } catch { return null; }
	const fm = head.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? '';
	const field = (k: string) => fm.match(new RegExp(`^${k}:\\s*(.+)$`, 'm'))?.[1].trim().replace(/^"(.*)"$/, '$1');
	const title = field('title') ?? head.match(/^#\s+(.+)$/m)?.[1].trim();
	if (!title) return null;
	const id = field('id') ?? file.replace(/\.md$/i, '').split('-').slice(0, 2).join('-').toUpperCase();
	return { id, title, status: field('status'), file };
}

function docsIn(dir: string, re: RegExp): Doc[] {
	if (!existsSync(dir)) return [];
	try {
		return readdirSync(dir).filter((f) => re.test(f)).sort().reverse()
			.map((f) => readDoc(join(dir, f), f)).filter((d): d is Doc => !!d);
	} catch { return []; }
}

function bulletLines(path: string): string[] {
	let text: string;
	try { text = readFileSync(path, 'utf8'); } catch { return []; }
	return text.replace(/\r\n/g, '\n').split('\n')
		.map((l) => l.replace(/<!--.*?-->/g, '').trim())
		.filter((l) => /^[-*]\s+\S/.test(l))
		.map((l) => clip(l));
}

function pendingInbox(root: string, repoPath: string): string[] {
	const repoDir = join(root, safeSegment(basename(repoPath)));
	const dirs: [string, string][] = [];
	try {
		for (const sub of readdirSync(repoDir)) dirs.push([join(repoDir, sub), sub]);
	} catch { /* no entries for this repo */ }
	dirs.push([join(root, 'UnityKB'), 'unity']);
	const found: { line: string; mtime: number }[] = [];
	for (const [dir, label] of dirs) {
		let files: string[];
		try { files = readdirSync(dir).filter((f) => f.endsWith('.md')); } catch { continue; }
		for (const f of files) {
			const doc = readDoc(join(dir, f), f);
			if (!doc) continue;
			let mtime = 0;
			try { mtime = statSync(join(dir, f)).mtimeMs; } catch { /* keep 0 */ }
			found.push({ line: clip(`- ${label}: ${doc.title}`), mtime });
		}
	}
	return found.sort((a, b) => b.mtime - a.mtime).map((x) => x.line);
}

export function buildDestinationDigest(repoPath: string | undefined, opts: DigestOpts = {}): string {
	const sections: string[] = [];
	const add = (heading: string, lines: string[], budget: number) => {
		const kept = take(lines, budget);
		if (kept.length) sections.push(`${heading}\n${kept.join('\n')}`);
	};

	const globalMd = opts.globalClaudeMd ?? join(homedir(), '.claude', 'CLAUDE.md');
	// Own section and budget: appended after long project rules, the short global ones were truncated away
	// and the extractor re-emitted them as memories. Imperative rules first so they survive the cut.
	const imperative = (l: string) => /^[-*]\s+(never|no|do not|don't|always|prefer|use)\b/i.test(l);
	const globalRules = [...new Set(bulletLines(globalMd))];
	const globalSorted = [...globalRules.filter(imperative), ...globalRules.filter((l) => !imperative(l))];
	add('Global rules already in ~/.claude/CLAUDE.md:', globalSorted, BUDGET.globalRules);
	const rules = repoPath
		? [...bulletLines(join(repoPath, '_documents', 'project-rules.md')), ...bulletLines(join(repoPath, 'CLAUDE.md'))].filter((l) => !globalRules.includes(l))
		: [];
	add('Rules already in CLAUDE.md / project-rules:', [...new Set(rules)], BUDGET.rules);

	if (repoPath) {
		const docs = join(repoPath, '_documents');
		add('Open bugs:', docsIn(join(docs, 'bugs'), /^bug-.*\.md$/i)
			.filter((d) => d.status === 'open' || d.status === 'in-progress').map((d) => clip(`- ${d.id}: ${d.title}`)), BUDGET.bugs);
		add('Pending inbox entries (not filed yet):', pendingInbox(opts.inboxRoot ?? getNexusConfig().capture.inbox_dir, repoPath), BUDGET.inbox);
		add('Recorded decisions (ADR/DDR):', docsIn(join(docs, 'decisions'), /^(adr|ddr)-.*\.md$/i).map((d) => clip(`- ${d.id}: ${d.title}`)), BUDGET.decisions);
		add('Features:', docsIn(join(docs, 'features'), /^feature-.*\.md$/i)
			.filter((d) => d.status !== 'cancelled').map((d) => clip(`- ${d.id}: ${d.title}${d.status ? ` [${d.status}]` : ''}`)), BUDGET.features);
	}
	return sections.join('\n\n');
}
