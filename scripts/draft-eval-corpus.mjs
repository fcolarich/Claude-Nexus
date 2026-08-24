#!/usr/bin/env node
/**
 * Draft eval corpus sampler (D-016, task-022).
 *
 * Opens the eval baseline snapshot READ-ONLY (never getDb(), never the live
 * nexus.db) and samples memory clusters stratified across project / global /
 * context-discriminating (memory_type or decay_class turns the answer).
 * Emits 30 JSONL rows to stdout, first-pass `relevant` arrays only — a later
 * human-audit task corrects them. Structural validation runs before any row
 * is printed; a failed check aborts with no output.
 *
 * Usage: node scripts/draft-eval-corpus.mjs > scripts/recall-eval-corpus.jsonl
 */

import Database from 'better-sqlite3';

// Path recorded in .flow/tdd/retrieval-recall-indexing-20260821-1419/eval-baseline-snapshot.md.
// Every later eval task in this pipeline must read this exact snapshot, not the live DB.
const SNAPSHOT_PATH = String.raw`C:\Users\Fran\.claude\memories\nexus-2026-08-21T15-41-52.196Z-eval-baseline.db`;

const ROWS_PER_STRATUM = 10;

function liveMemories(db) {
	return db.prepare(`
		SELECT id, title, project, memory_type, decay_class, scope
		FROM memories
		WHERE review_status = 'approved' AND superseded_by IS NULL
		ORDER BY project, memory_type, decay_class, id
	`).all();
}

// Drop leading "Fix:"/"TODO:"-style labels and trailing punctuation so a title
// reads as a topic phrase rather than a memory-store sentence.
function topicFromTitle(title) {
	return title
		.replace(/^[A-Za-z][A-Za-z0-9_ -]{0,20}:\s*/, '')
		.replace(/[.!?]+$/, '')
		.trim()
		.toLowerCase();
}

function craftQuery(stratum, cluster) {
	const rep = cluster.members[0];
	const topic = topicFromTitle(rep.title) || rep.title.toLowerCase();
	if (stratum === 'project') {
		return `In this project, what's the guidance on ${topic}?`;
	}
	if (stratum === 'global') {
		return `Across projects, what's our approach to ${topic}?`;
	}
	// context-discriminating: phrase leans on memory_type/decay_class explicitly,
	// since that's the axis the context header is supposed to disambiguate.
	return `What ${rep.memory_type} do we have about ${topic}, and is it ${rep.decay_class}?`;
}

// Group memories, then keep only groups with >= 2 members (row needs >= 2 relevant ids).
function clusterBy(memories, keyFn) {
	const map = new Map();
	for (const m of memories) {
		const key = keyFn(m);
		if (key === null) continue;
		if (!map.has(key)) map.set(key, []);
		map.get(key).push(m);
	}
	return [...map.entries()]
		.filter(([, members]) => members.length >= 2)
		.map(([key, members]) => ({ key, members: members.slice(0, 4) }));
}

function buildRows(memories) {
	const rows = [];
	let seq = 1;
	const nextId = () => `q${String(seq++).padStart(3, '0')}`;

	// project stratum: cluster by project, one row per distinct project (cycle
	// through sub-clusters by memory_type within a project if fewer than 10
	// distinct qualifying projects).
	const byProject = clusterBy(
		memories.filter((m) => m.project),
		(m) => m.project,
	);
	const byProjectAndType = clusterBy(
		memories.filter((m) => m.project),
		(m) => `${m.project}\u0000${m.memory_type}`,
	);
	const projectClusters = [...byProject, ...byProjectAndType]
		.sort((a, b) => b.members.length - a.members.length)
		.filter((c, i, arr) => arr.findIndex((o) => o.key === c.key) === i)
		.slice(0, ROWS_PER_STRATUM);
	for (const cluster of projectClusters) {
		rows.push({
			id: nextId(),
			query: craftQuery('project', cluster),
			project: cluster.members[0].project,
			relevant: cluster.members.map((m) => m.id),
			stratum: 'project',
			notes: `draft: sampled from project cluster "${cluster.key}" (${cluster.members.length} candidates), needs human audit`,
		});
	}

	// global stratum: cluster global/shared-scope memories by memory_type, so
	// the query is genuinely cross-project.
	const globalPool = memories.filter((m) => m.scope === 'global' || m.scope === 'shared');
	const globalClusters = clusterBy(globalPool, (m) => `${m.memory_type}\u0000${m.decay_class}`)
		.sort((a, b) => b.members.length - a.members.length)
		.slice(0, ROWS_PER_STRATUM);
	for (const cluster of globalClusters) {
		rows.push({
			id: nextId(),
			query: craftQuery('global', cluster),
			project: null,
			relevant: cluster.members.map((m) => m.id),
			stratum: 'global',
			notes: `draft: sampled from global/shared cluster "${cluster.key}" (${cluster.members.length} candidates), needs human audit`,
		});
	}

	// context-discriminating stratum: cluster by memory_type+decay_class across
	// all scopes, favoring diversity of memory_type across the 10 rows.
	const cdClusters = clusterBy(memories, (m) => `${m.memory_type}\u0000${m.decay_class}`)
		.sort((a, b) => b.members.length - a.members.length);
	const usedTypes = new Set();
	const cdChosen = [];
	for (const cluster of cdClusters) {
		const type = cluster.members[0].memory_type;
		if (usedTypes.has(type)) continue;
		usedTypes.add(type);
		cdChosen.push(cluster);
		if (cdChosen.length >= ROWS_PER_STRATUM) break;
	}
	for (const cluster of cdClusters) {
		if (cdChosen.length >= ROWS_PER_STRATUM) break;
		if (cdChosen.includes(cluster)) continue;
		cdChosen.push(cluster);
	}
	for (const cluster of cdChosen.slice(0, ROWS_PER_STRATUM)) {
		rows.push({
			id: nextId(),
			query: craftQuery('context-discriminating', cluster),
			project: cluster.members[0].project,
			relevant: cluster.members.map((m) => m.id),
			stratum: 'context-discriminating',
			notes: `draft: sampled from memory_type/decay_class cluster "${cluster.key}" (${cluster.members.length} candidates), correct answer turns on that axis, needs human audit`,
		});
	}

	return rows;
}

function validate(rows, liveIdSet) {
	const errors = [];

	if (rows.length !== 30) {
		errors.push(`expected 30 rows, got ${rows.length}`);
	}

	const ids = rows.map((r) => r.id);
	const uniqueIds = new Set(ids);
	if (uniqueIds.size !== ids.length) {
		errors.push(`row ids are not unique: ${ids.length} rows, ${uniqueIds.size} unique ids`);
	}

	const strataCounts = { project: 0, global: 0, 'context-discriminating': 0 };
	for (const r of rows) {
		if (r.stratum in strataCounts) strataCounts[r.stratum]++;
	}
	for (const [stratum, count] of Object.entries(strataCounts)) {
		if (count !== ROWS_PER_STRATUM) {
			errors.push(`stratum "${stratum}" has ${count} rows, expected ${ROWS_PER_STRATUM}`);
		}
	}

	for (const r of rows) {
		if (!Array.isArray(r.relevant) || r.relevant.length < 2) {
			errors.push(`row ${r.id} has fewer than 2 relevant ids`);
			continue;
		}
		for (const relId of r.relevant) {
			if (!liveIdSet.has(relId)) {
				errors.push(`row ${r.id} relevant id ${relId} does not resolve to a live memories.id`);
			}
		}
	}

	return errors;
}

function main() {
	const db = new Database(SNAPSHOT_PATH, { readonly: true });
	let memories;
	try {
		memories = liveMemories(db);
	} finally {
		db.close();
	}

	const liveIdSet = new Set(memories.map((m) => m.id));
	const rows = buildRows(memories);

	const errors = validate(rows, liveIdSet);
	if (errors.length > 0) {
		for (const e of errors) console.error(`VALIDATION FAILED: ${e}`);
		process.exit(1);
	}

	for (const row of rows) {
		process.stdout.write(JSON.stringify(row) + '\n');
	}
	console.error(`ok: 30 rows (10/10/10), all relevant ids resolve, sampled from ${memories.length} live memories`);
}

main();
