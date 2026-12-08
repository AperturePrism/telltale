#!/usr/bin/env node
/**
 * One-time migration: D1 → Store (Durable Object SQLite).
 *
 *   MIGRATION_TOKEN=... node scripts/migrate-d1-to-store.mjs <baseUrl>
 *
 * Reads every table out of D1 with `wrangler d1 execute --json`, then posts the
 * result to the worker's import endpoint, which replaces the object store's
 * contents. The import deletes before inserting, so this is safe to re-run.
 *
 * Accounts for the free-tier D1 read allowance: the export is a handful of
 * full-table SELECTs, so run it once.
 */

import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = join(ROOT, 'server');
const BASE = process.argv[2] ?? 'https://status.coldbreeze.tech';
const TOKEN = process.env.MIGRATION_TOKEN;
if (!TOKEN) {
  console.error('MIGRATION_TOKEN is required');
  process.exit(1);
}

/** Order matters only for readability; the import does not enforce FKs. */
const TABLES = [
  'devices',
  'segments',
  'metrics',
  'app_usage',
  'events',
  'telemetry',
  'manual_status',
  'admin',
  'sessions',
  'pair_codes',
  'notify_targets',
  'notify_rules',
];

function dumpTable(table) {
  const out = execFileSync(
    'npx',
    ['wrangler', 'd1', 'execute', 'devmon', '--remote', '--json', '--command', `SELECT * FROM ${table}`],
    { cwd: SERVER, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, env: process.env },
  );
  // wrangler prints a JSON array of results, one object per statement.
  const parsed = JSON.parse(out);
  const first = Array.isArray(parsed) ? parsed[0] : parsed;
  const rows = first?.results ?? [];
  return rows;
}

async function main() {
  console.log(`exporting from D1 → ${BASE}`);
  const tables = {};
  let total = 0;
  for (const t of TABLES) {
    try {
      const rows = dumpTable(t);
      tables[t] = rows;
      total += rows.length;
      console.log(`  ${t.padEnd(16)} ${String(rows.length).padStart(6)} rows`);
    } catch (err) {
      console.error(`  ${t}: export failed — ${err.message.slice(0, 120)}`);
      process.exit(1);
    }
  }
  console.log(`total ${total} rows`);

  let cookie = '';
  async function req(path, opts = {}) {
    const headers = { ...(opts.headers ?? {}) };
    if (cookie) headers.cookie = cookie;
    if (opts.body && typeof opts.body !== 'string') {
      headers['content-type'] = 'application/json';
      opts.body = JSON.stringify(opts.body);
    }
    const r = await fetch(BASE + path, { ...opts, headers });
    const sc = r.headers.get('set-cookie');
    if (sc) cookie = sc.split(';')[0];
    const text = await r.text();
    let body;
    try { body = JSON.parse(text); } catch { body = text; }
    return { status: r.status, body };
  }

  // No login: the target store is empty, so it has no admin account yet.
  // The migration token is the only credential, and it is removed afterwards.
  console.log('importing into the object store…');
  const res = await req('/api/admin/store/import', {
    method: 'POST',
    body: { token: TOKEN, tables },
  });
  if (res.status !== 200) {
    console.error('import failed:', res.status, JSON.stringify(res.body).slice(0, 400));
    process.exit(1);
  }
  console.log('written:', JSON.stringify(res.body.written));

  const stats = await req(`/api/admin/store/stats?token=${encodeURIComponent(TOKEN)}`);
  console.log('store row counts:', JSON.stringify(stats.body.tables ?? stats.body));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});