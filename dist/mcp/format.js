export function formatSearchResults(atomResults, memResults) {
    if (atomResults.length === 0 && memResults.length === 0)
        return 'No results found.';
    const parts = [];
    if (memResults.length > 0) {
        parts.push('## Captured Memories');
        for (const r of memResults) {
            const badge = r.memory.scope === 'global' ? ' [GLOBAL]' : r.memory.scope === 'shared' ? ' [SHARED]' : '';
            const conf = (r.memory.confidence * 100).toFixed(0);
            parts.push(`### [${r.memory.memory_type}] ${r.memory.title}${badge}\n_Confidence: ${conf}% | ${r.memory.decay_class}_\n\n${r.memory.body}`);
        }
    }
    if (atomResults.length > 0) {
        if (parts.length > 0)
            parts.push('---');
        parts.push('## Knowledge Atoms (agents, skills, plans, notes)');
        for (const r of atomResults) {
            const badge = r.atom.scope === 'global' ? ' [GLOBAL]' : r.atom.scope === 'shared' ? ' [SHARED]' : '';
            const source = r.atom.project || 'global';
            parts.push(`### ${r.atom.title}${badge ? ' ' + badge : ''}\n_Source: ${source} | ${r.atom.atom_type}_\n\n${r.atom.body}`);
        }
    }
    return parts.join('\n\n');
}
export function formatCrossrefResults(entries) {
    if (entries.length === 0)
        return 'No cross-references found.';
    const parts = ['# Cross-References\n'];
    for (const e of entries) {
        const badge = e.linkType ? ` [${e.linkType}]` : '';
        parts.push(`### ${e.title}${badge}\n_${e.atomType} | score: ${e.score.toFixed(2)}_\n\n${e.snippet}`);
    }
    return parts.join('\n\n');
}
export function formatPromotionCandidates(rows) {
    if (rows.length === 0)
        return 'No promotion candidates found.';
    const grouped = new Map();
    for (const row of rows) {
        const bucket = grouped.get(row.promotionTarget) ?? [];
        bucket.push(row);
        grouped.set(row.promotionTarget, bucket);
    }
    const sections = [];
    for (const [tgt, candidates] of grouped) {
        const lines = candidates.map(c => {
            const session = c.sourceSessionId ? ` session:${c.sourceSessionId.slice(0, 8)}` : '';
            const conf = (c.confidence * 100).toFixed(0);
            return `- **${c.title}** (${conf}%${session})\n  ${c.body.slice(0, 200).replace(/\n/g, ' ')}\n  _id: ${c.id}_`;
        });
        sections.push(`## ${tgt}\n\n${lines.join('\n')}`);
    }
    return `# Promotion Candidates (${rows.length} total)\n\n${sections.join('\n\n')}`;
}
//# sourceMappingURL=format.js.map