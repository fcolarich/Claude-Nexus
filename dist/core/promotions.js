export function getPromotionCandidates(db, opts = {}) {
    let sql = `SELECT id, title, body, confidence, source_session_id, promotion_target
             FROM memories
             WHERE promotion_target != 'none'
               AND promoted_to IS NULL
               AND review_status != 'rejected'
               AND superseded_by IS NULL`;
    const params = [];
    if (opts.project) {
        sql += ` AND project = ?`;
        params.push(opts.project);
    }
    if (opts.target) {
        sql += ` AND promotion_target = ?`;
        params.push(opts.target);
    }
    sql += ` ORDER BY promotion_target, confidence DESC`;
    const rows = db.prepare(sql).all(...params);
    return rows.map(r => ({
        id: r.id,
        title: r.title,
        body: r.body,
        confidence: r.confidence,
        sourceSessionId: r.source_session_id,
        promotionTarget: r.promotion_target,
    }));
}
//# sourceMappingURL=promotions.js.map