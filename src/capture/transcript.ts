/**
 * Transcript reader + condenser — the Observer layer of the capture pipeline.
 *
 * Reads a Claude Code session JSONL from a cursor index, strips noise (system
 * reminders, bulky tool output), and condenses it into LLM-ready text for the
 * Reflector. Also reports whether the new window holds any memory-worthy signal,
 * so the Reflector can skip the LLM call on trivial windows.
 */

import { existsSync, openSync, fstatSync, readSync, closeSync } from 'fs';

/** Hard cap on condensed text handed to the extractor (~15-20k tokens). */
const MAX_CHARS = 60_000;
const TOOL_RESULT_CAP = 200;
const TOOL_INPUT_CAP = 160;

const READ_BYTES = 4 * 1024 * 1024;

/**
 * Lines of a transcript, read piecewise: Node cannot hold a file over 512 MB in one string, so
 * readFileSync threw on every turn of a long session and its capture stopped for good.
 */
export function* transcriptLines(jsonlPath: string, readBytes = READ_BYTES): Generator<string> {
  const fd = openSync(jsonlPath, 'r');
  try {
    const buf = Buffer.alloc(readBytes);
    let rest = Buffer.alloc(0);
    for (let n = readSync(fd, buf, 0, readBytes, null); n > 0; n = readSync(fd, buf, 0, readBytes, null)) {
      const data = Buffer.concat([rest, buf.subarray(0, n)]);
      let start = 0;
      for (let end = data.indexOf(10); end !== -1; end = data.indexOf(10, start)) {
        yield data.toString('utf-8', start, end);
        start = end + 1;
      }
      rest = data.subarray(start);
    }
    if (rest.length > 0) yield rest.toString('utf-8');
  } finally { closeSync(fd); }
}

export interface TranscriptWindow {
  text: string;          // condensed, LLM-ready — the WHOLE window, uncropped
  chunks: string[];      // text split into extractor-sized pieces, in order
  rawLines: string[];    // raw JSONL lines sliced from fromIndex (uncondensed)
  totalLines: number;    // total lines in the file (the next cursor value)
  newLines: number;      // lines read in this window
  hasSignal: boolean;    // false => trivial window, skip extraction
  truncated: boolean;    // window needed more than one chunk
}

/**
 * Split condensed text into <=maxChars pieces on paragraph, then line,
 * boundaries. A single line longer than maxChars is hard-split rather than
 * dropped — losing it is worse than cutting it.
 */
export function chunkText(text: string, maxChars: number = MAX_CHARS): string[] {
  if (text.length <= maxChars) return [text];

  const chunks: string[] = [];
  let current = '';

  const flush = () => {
    if (current.length > 0) { chunks.push(current); current = ''; }
  };

  for (const block of text.split('\n\n')) {
    for (const piece of block.length > maxChars ? block.split('\n') : [block]) {
      if (piece.length > maxChars) {
        flush();
        for (let i = 0; i < piece.length; i += maxChars) chunks.push(piece.slice(i, i + maxChars));
        continue;
      }
      const candidate = current.length === 0 ? piece : `${current}\n\n${piece}`;
      if (candidate.length > maxChars) {
        flush();
        current = piece;
      } else {
        current = candidate;
      }
    }
  }
  flush();
  return chunks;
}

interface RawEntry {
  type?: string;
  message?: { role?: string; content?: unknown };
}

/** Remove harness-injected noise that is never memory-worthy. */
function stripNoise(s: string): string {
  return s
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .replace(/<local-command-[^>]*>[\s\S]*?<\/local-command-[^>]*>/g, '')
    .replace(/<command-[a-z-]+>[\s\S]*?<\/command-[a-z-]+>/g, '')
    .replace(/<[a-z-]*system[a-z-]*>[\s\S]*?<\/[a-z-]*system[a-z-]*>/gi, '')
    .trim();
}

function truncate(s: string, cap: number): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > cap ? t.slice(0, cap) + '…' : t;
}

interface Block { type?: string; text?: string; name?: string; id?: string; tool_use_id?: string; input?: unknown; content?: unknown; is_error?: boolean }

/**
 * Tools whose successful output is document/file content rather than a fact
 * about the system. Their bodies are what turns "Claude read a book chapter"
 * into a durable memory about the book. Matched on the bare name or on the
 * trailing segment of an MCP-namespaced name (mcp__server__search_code).
 */
const CONTENT_TOOL_RE = /(^|__)(read|grep|glob|webfetch|websearch|notebookread|search_code|search_unity_knowledge)$/i;

const OMITTED = '<content omitted by nexus capture filter>';

/**
 * Blank successful content-tool result bodies inside one raw JSONL line.
 *
 * Operates on the RAW line, not the condensed text, because reflect() feeds
 * window.rawLines to VCC and uses VCC's output as the extraction text — a
 * filter applied only to the condensed text would be bypassed on that path.
 *
 * Errors always keep their bodies. An unidentifiable tool_use_id is scrubbed
 * rather than kept: leaking file content is the failure being fixed, and the
 * only cost is losing a little context at a window boundary.
 */
function scrubLine(line: string, toolNames: Map<string, string>): string {
  let entry: { message?: { content?: unknown } };
  try { entry = JSON.parse(line); } catch { return line; }
  const content = entry?.message?.content;
  if (!Array.isArray(content)) return line;

  let changed = false;
  for (const b of content as Block[]) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'tool_use' && typeof b.id === 'string') {
      toolNames.set(b.id, typeof b.name === 'string' ? b.name : 'tool');
    } else if (b.type === 'tool_result' && !b.is_error) {
      const name = typeof b.tool_use_id === 'string' ? toolNames.get(b.tool_use_id) : undefined;
      if (name === undefined || CONTENT_TOOL_RE.test(name)) {
        b.content = OMITTED;
        changed = true;
      }
    }
  }
  return changed ? JSON.stringify(entry) : line;
}

/** Convert one message's content blocks into condensed transcript lines. */
function renderContent(content: unknown, role: string): string[] {
  const out: string[] = [];

  if (typeof content === 'string') {
    const clean = stripNoise(content);
    if (clean) out.push(`${role === 'user' ? 'User' : 'Assistant'}: ${clean}`);
    return out;
  }
  if (!Array.isArray(content)) return out;

  for (const raw of content as Block[]) {
    if (!raw || typeof raw !== 'object') continue;
    if (raw.type === 'text' && typeof raw.text === 'string') {
      const clean = stripNoise(raw.text);
      if (clean) out.push(`${role === 'user' ? 'User' : 'Assistant'}: ${clean}`);
    } else if (raw.type === 'tool_use') {
      const input = raw.input !== undefined ? truncate(JSON.stringify(raw.input), TOOL_INPUT_CAP) : '';
      out.push(`Assistant → ${raw.name ?? 'tool'}(${input})`);
    } else if (raw.type === 'tool_result') {
      let body = '';
      if (typeof raw.content === 'string') body = raw.content;
      else if (Array.isArray(raw.content)) {
        body = (raw.content as Block[]).filter(b => b?.type === 'text').map(b => b.text ?? '').join(' ');
      }
      const tag = raw.is_error ? 'tool ERROR' : 'tool result';
      const t = truncate(body, TOOL_RESULT_CAP);
      if (t) out.push(`[${tag}] ${t}`);
      else if (raw.is_error) out.push(`[${tag}]`);
    }
    // 'thinking' and other block types are dropped
  }
  return out;
}

const CORRECTION_RE = /\b(no,|don'?t|stop|actually|that'?s? wrong|not like that|instead|never (do|use)|that'?s not what)\b/i;
const PREFERENCE_RE = /\b(I prefer|always |never |from now on|going forward|in future|make sure (to|you)|please (always|never))\b/i;

const SEGMENT_RE = /^(User: |Assistant: |Assistant → |\[tool result\] |\[tool ERROR\] ?)/;
// A task notification carrying a <result> is a subagent's report, not transport.
const TRANSPORT_RE = /<task-notification>(?:(?!<result>|<\/task-notification>)[\s\S])*<\/task-notification>|<(side-sessions-event|ci-monitor-event)\b[\s\S]*?<\/\1>|^Tool loaded\.$|^\[Request interrupted[^\]]*\]$/g;
const SHALLOW_PROSE_CHARS = 300;
const SHALLOW_TOTAL_CHARS = 1500;

/**
 * Worthiness gate over a condensed window: why it is not worth a model call, or
 * null to extract. Narrow on purpose: on 3,441 replayed windows neither size, tool
 * mix nor wording predicted an empty result beyond the very small ones, so do not
 * loosen the limits without re-running scripts/replay-worthiness.mjs.
 */
export function worthinessSkip(condensed: string): 'transport-noise' | 'shallow' | null {
  const segments: { kind: string; body: string }[] = [];
  for (const line of condensed.split('\n')) {
    const prefix = SEGMENT_RE.exec(line)?.[1];
    if (prefix) segments.push({ kind: prefix.trim(), body: line.slice(prefix.length) });
    else if (segments.length) segments[segments.length - 1].body += `\n${line}`;
    else segments.push({ kind: 'Assistant:', body: line });
  }

  let prose = 0;
  let total = 0;
  for (const { kind, body } of segments) {
    if (kind.startsWith('[tool ERROR')) return null;
    const text = kind === 'User:' ? body.trim().replace(TRANSPORT_RE, '').trim() : body.trim();
    if (kind === 'User:' && (CORRECTION_RE.test(text) || PREFERENCE_RE.test(text))) return null;
    total += text.length;
    if (kind === 'User:' || kind === 'Assistant:') prose += text.length;
  }

  if (total === 0) return 'transport-noise';
  return prose < SHALLOW_PROSE_CHARS && total < SHALLOW_TOTAL_CHARS ? 'shallow' : null;
}

/**
 * Read a session JSONL from `fromIndex` to the end and condense it.
 * `fromIndex` is the count of lines already reflected (sessions.last_reflected_index).
 */
export function readTranscriptWindow(jsonlPath: string, fromIndex: number): TranscriptWindow {
  if (!existsSync(jsonlPath)) {
    return { text: '', chunks: [], rawLines: [], totalLines: 0, newLines: 0, hasSignal: false, truncated: false };
  }

  const fresh: string[] = [];
  let totalLines = 0;
  for (const line of transcriptLines(jsonlPath)) {
    if (line.trim() && totalLines++ >= fromIndex) fresh.push(line);
  }

  // Scrub before anything consumes the window. Order matters: tool_use always
  // precedes its tool_result, so a single forward pass resolves every id it can.
  const toolNames = new Map<string, string>();
  const scrubbed = fresh.map(l => scrubLine(l, toolNames));

  const rendered: string[] = [];
  let userMessages = 0;
  let exchanges = 0;
  let markerSignal = false;
  let toolErrors = 0;

  for (const line of scrubbed) {
    let entry: RawEntry;
    try { entry = JSON.parse(line); } catch { continue; }

    const role = entry.message?.role ?? entry.type;
    if (role !== 'user' && role !== 'assistant') continue;

    const parts = renderContent(entry.message?.content, role);
    if (parts.length === 0) continue;
    exchanges++;

    for (const p of parts) {
      if (p.startsWith('User: ')) {
        userMessages++;
        const txt = p.slice(6);
        if (CORRECTION_RE.test(txt) || PREFERENCE_RE.test(txt)) markerSignal = true;
      }
      if (p.startsWith('[tool ERROR]')) toolErrors++;
    }
    rendered.push(parts.join('\n'));
  }

  // The whole window, uncropped. It used to be cropped to the most recent
  // MAX_CHARS while reflect() advanced the cursor past all of it, so the
  // start of every long window was discarded and never revisited. Chunking
  // costs one model call per chunk and loses nothing.
  const text = rendered.join('\n\n');
  const chunks = chunkText(text, MAX_CHARS);
  const truncated = chunks.length > 1;

  // Observer gate: extract when there is a real exchange or an explicit marker.
  const hasSignal = markerSignal || toolErrors > 0 || (userMessages >= 1 && exchanges >= 4);

  return { text, chunks, rawLines: scrubbed, totalLines, newLines: scrubbed.length, hasSignal, truncated };
}

// Enough for the last few turns; a prompt hook cannot afford to parse a 50 MB transcript.
const TAIL_BYTES = 256 * 1024;

/** Last `chars` characters of the most recent assistant text in a session JSONL, or '' if none is near the end. */
export function lastAssistantTail(jsonlPath: string, chars: number): string {
	let fd: number;
	try { fd = openSync(jsonlPath, 'r'); } catch { return ''; }
	try {
		const size = fstatSync(fd).size;
		const buf = Buffer.alloc(Math.min(size, TAIL_BYTES));
		const read = readSync(fd, buf, 0, buf.length, size - buf.length);
		// The first line may be cut: it fails JSON.parse and is skipped.
		for (const line of buf.toString('utf-8', 0, read).split('\n').reverse()) {
			if (!line.includes('"assistant"')) continue;
			let e: { type?: string; isSidechain?: boolean; message?: { content?: unknown } };
			try { e = JSON.parse(line); } catch { continue; }
			if (e.type !== 'assistant' || e.isSidechain || !Array.isArray(e.message?.content)) continue;
			const text = (e.message.content as Block[]).filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n').trim();
			if (text) return text.slice(-chars);
		}
		return '';
	} catch { return ''; } finally { closeSync(fd); }
}

export interface UserPrompt { ts: number; text: string }

/**
 * Every real user-typed prompt in a session JSONL, in file order, with its epoch-ms timestamp.
 * Skips tool results, meta/sidechain entries and harness noise. A slash command (stored as
 * <command-name>/<command-args> tags) is rebuilt as "/name args", which is what the
 * UserPromptSubmit hook saw.
 */
export function extractUserPrompts(jsonlPath: string): UserPrompt[] {
  if (!existsSync(jsonlPath)) return [];
  const out: UserPrompt[] = [];
  for (const line of transcriptLines(jsonlPath)) {
    if (!line.includes('"user"') && !line.includes('queued_command')) continue;
    let e: { type?: string; isMeta?: boolean; isSidechain?: boolean; timestamp?: string; message?: { role?: string; content?: unknown }; attachment?: { type?: string; prompt?: unknown } };
    try { e = JSON.parse(line); } catch { continue; }
    if (e.isSidechain) continue;
    const ts = Date.parse(e.timestamp ?? '');
    if (Number.isNaN(ts)) continue;
    let raw = '';
    if (e.type === 'attachment') {
      // A prompt typed (or a cross-session message received) mid-turn: also fires the hook.
      if (e.attachment?.type !== 'queued_command' || typeof e.attachment.prompt !== 'string') continue;
      raw = e.attachment.prompt;
    } else {
      if (e.type !== 'user' || e.message?.role !== 'user') continue;
      const c = e.message.content;
      if (typeof c === 'string') raw = c;
      else if (Array.isArray(c)) raw = (c as Block[]).filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n');
      // Meta entries are harness-written; only a received cross-session message is a hook prompt.
      if (e.isMeta && !raw.includes('<cross-session-message')) continue;
    }
    const name = /<command-name>\s*([^<]+?)\s*<\/command-name>/.exec(raw)?.[1];
    const text = name
      ? `${name} ${/<command-args>([\s\S]*?)<\/command-args>/.exec(raw)?.[1] ?? ''}`.trim()
      : stripNoise(raw);
    if (text) out.push({ ts, text });
  }
  return out.sort((a, b) => a.ts - b.ts); // queued entries are written out of order
}
