export const DAEMON_PROTOCOL_VERSION = 1;
export const ROUTES = {
    health: '/health', // liveness only — reserved, unauthenticated, never anything else
    diagnostics: '/diagnostics', // nexus_health — renamed to avoid colliding with the liveness route
    search: '/search',
    context: '/context',
    recall: '/recall',
    recallByQuery: '/recall_by_query', // new — used by capture/prompt-runner.ts
    shared: '/shared',
    setInit: '/set_init',
    project: '/project',
    sessions: '/sessions',
    searchSession: '/search_session',
    remember: '/remember',
    rememberBatch: '/remember_batch',
    stats: '/stats',
    verify: '/verify',
    feedback: '/feedback',
    consolidate: '/consolidate',
    distill: '/distill',
    crossref: '/crossref',
    promotions: '/promotions',
    markPromoted: '/mark_promoted',
    shutdown: '/shutdown',
};
//# sourceMappingURL=daemon-protocol.js.map