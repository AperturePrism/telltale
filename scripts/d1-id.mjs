#!/usr/bin/env node
/**
 * Small helper for scripts/deploy.sh.
 *
 *   node scripts/d1-id.mjs list            print the id of the "devmon" database
 *   node scripts/d1-id.mjs set <id>        write it into server/wrangler.jsonc
 *
 * Kept out of the shell so quoting cannot mangle the JSON handling.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG = join(ROOT, 'server', 'wrangler.jsonc');
const DB_NAME = 'devmon';

const [, , cmd, arg] = process.argv;

function readStdin() {
  return new Promise((resolve) => {
    let s = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => (s += c));
    process.stdin.on('end', () => resolve(s));
  });
}

if (cmd === 'list') {
  const raw = await readStdin();
  try {
    const j = JSON.parse(raw);
    const list = Array.isArray(j) ? j : (j.result ?? j.databases ?? []);
    const db = list.find((x) => x.name === DB_NAME);
    process.stdout.write(db ? (db.uuid ?? db.id ?? '') : '');
  } catch {
    process.stdout.write('');
  }
  process.exit(0);
}

if (cmd === 'set') {
  // Wrangler's API now requires the dashed UUID form for D1 ids; a bare
  // 32-hex id is rejected with "Invalid property: databaseId => Invalid uuid".
  const normalized = arg ? arg.trim().toLowerCase() : '';
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(normalized)) {
    console.error(`invalid database id (need dashed uuid): ${arg}`);
    process.exit(1);
  }
  const src = readFileSync(CONFIG, 'utf8');
  const out = src.replace(/("database_id"\s*:\s*")[^"]*(")/, `$1${normalized}$2`);
  if (out === src && !src.includes(normalized)) {
    console.error('could not find database_id in wrangler.jsonc');
    process.exit(1);
  }
  writeFileSync(CONFIG, out);
  console.log(`wrangler.jsonc database_id -> ${normalized}`);
  process.exit(0);
}

console.error('usage: d1-id.mjs list|set <id>');
process.exit(2);
