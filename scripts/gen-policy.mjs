#!/usr/bin/env node
/**
 * Writes POLICY.md (rendered from src/capture/routing-policy.ts) into the inbox root.
 * Usage: node scripts/gen-policy.mjs [--out C:/Fran/_Inboxes/POLICY.md]
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { renderPolicyMarkdown } = await import(pathToFileURL(resolve(root, 'dist/capture/routing-policy.js')).href);

const i = process.argv.indexOf('--out');
const out = i === -1 ? 'C:/Fran/_Inboxes/POLICY.md' : process.argv[i + 1];
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, renderPolicyMarkdown());
console.log(`wrote ${out}`);
