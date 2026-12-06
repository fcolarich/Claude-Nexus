#!/usr/bin/env node
/**
 * Snapshot the live nexus.db (opened readonly) with VACUUM INTO.
 *   node scripts/snapshot-db.mjs OUT_PATH
 */
import Database from 'better-sqlite3';
import { homedir } from 'node:os';
import { join } from 'node:path';

const out = process.argv[2];
if (!out) { console.error('usage: snapshot-db.mjs OUT_PATH'); process.exit(1); }
const live = new Database(join(homedir(), '.claude', 'memories', 'nexus.db'), { readonly: true });
live.prepare('VACUUM INTO ?').run(out);
live.close();
console.log('snapshot written', out);
