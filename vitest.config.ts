import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'tests/**/*.test.ts'],
    environment: 'node',
    // The legacy reflect() tests inject the legacy extractor; routing tests pass deps.routing explicitly.
    env: { NEXUS_ROUTING: 'off' },
  },
});
