import { buildBm25Corpus, rrfMerge } from './links.js';
import { generateEmbedding } from './embeddings.js';
export async function crossref(db, query, opts = {}) {
    const cap = opts.limit ?? 10;
    const knnLimit = cap * 2;
    // Dense KNN over atoms_vec
    const denseResults = [];
    try {
        const vec = await generateEmbedding(query);
        if (vec) {
            const { vecToBlob, normalize } = await import('./memories.js');
            const blob = vecToBlob(normalize(vec));
            const knnRows = db.prepare(`SELECT a.id, av.distance FROM atoms_vec av
         JOIN atoms a ON a.rowid = av.rowid
         WHERE av.embedding MATCH ?
         ORDER BY av.distance
         LIMIT ?`).all(blob, knnLimit);
            for (const r of knnRows) {
                const sim = Math.max(0, 1 - (r.distance * r.distance) / 2);
                denseResults.push({ id: r.id, score: sim });
            }
        }
    }
    catch {
        // atoms_vec unavailable — BM25-only fallback
    }
    // BM25
    const bm25Results = [];
    try {
        const allAtoms = db.prepare(`SELECT id, title, body FROM atoms`).all();
        if (allAtoms.length >= 3) {
            const corpus = buildBm25Corpus(allAtoms);
            const raw = corpus.search(query, knnLimit);
            for (const [ref, score] of raw) {
                bm25Results.push({ id: ref, score });
            }
        }
    }
    catch {
        // BM25 failed
    }
    // RRF merge
    const merged = rrfMerge(bm25Results, denseResults, cap);
    if (merged.length === 0)
        return [];
    // Normalize scores to [0, 1]
    const maxScore = merged[0].score || 1;
    const normalized = merged.map(r => ({ ...r, score: r.score / maxScore }));
    const entries = [];
    for (const r of normalized) {
        let atomRow;
        try {
            atomRow = db.prepare(`SELECT id, title, atom_type, body, project FROM atoms WHERE id = ?`).get(r.id);
        }
        catch {
            continue;
        }
        if (!atomRow)
            continue;
        if (opts.project && atomRow.project !== opts.project)
            continue;
        let linkType = null;
        try {
            const linkRow = db.prepare(`SELECT link_type FROM atom_links WHERE source_id = ? LIMIT 1`).get(r.id);
            linkType = linkRow?.link_type ?? null;
        }
        catch {
            // no link row
        }
        entries.push({
            title: atomRow.title,
            atomType: atomRow.atom_type,
            linkType,
            score: r.score,
            snippet: atomRow.body.slice(0, 300).replace(/\n/g, ' '),
        });
    }
    return entries;
}
//# sourceMappingURL=crossref.js.map