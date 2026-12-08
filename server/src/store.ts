/**
 * Store — the project's database, backed by Durable Object SQLite.
 *
 * Why not D1: D1's free allowance (5M row reads/day) is shared across every
 * database in an account, so a busy second project starves this one. Durable
 * Object SQLite has its own allowance, and because it runs beside the Worker
 * there is no network hop per query.
 *
 * Why not R2: object storage has no transactions, no partial update and no
 * query. Several things here need them — a pair code must be consumed exactly
 * once, a state change writes three rows that must not half-apply.
 *
 * The methods below mirror the shape of the D1 API (`run` / `all` / `first` /
 * `batch`) so the rest of the code keeps its SQL and its call sites; only the
 * transport changes. See d1-shim.ts.
 */

import { DurableObject } from 'cloudflare:workers';
import type { Env } from './types';
import { SCHEMA_STATEMENTS } from './schema-sql';

export interface SqlResult<T> {
  results: T[];
  success: true;
  meta: { changes: number };
}

export class Store extends DurableObject<Env> {
  private sql: SqlStorage;
  private ready = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
  }

  /** Apply the schema once per instance. Every statement is IF NOT EXISTS. */
  private ensureSchema() {
    if (this.ready) return;
    for (const stmt of SCHEMA_STATEMENTS) {
      this.ctx.storage.sql.exec(stmt);
    }
    this.ready = true;
  }

  // ------------------------------------------------------------ D1-shaped API

  async all(sql: string, params: unknown[] = []): Promise<SqlResult<Record<string, unknown>>> {
    this.ensureSchema();
    const cursor = this.ctx.storage.sql.exec(sql, ...params);
    return { results: cursor.toArray(), success: true, meta: { changes: 0 } };
  }

  async first(sql: string, params: unknown[] = []): Promise<Record<string, unknown> | null> {
    this.ensureSchema();
    const rows = this.ctx.storage.sql.exec(sql, ...params).toArray();
    return (rows.length ? rows[0] : null) as Record<string, unknown> | null;
  }

  async run(sql: string, params: unknown[] = []): Promise<SqlResult<never>> {
    this.ensureSchema();
    const cursor = this.ctx.storage.sql.exec(sql, ...params);
    // Drain so the statement actually executes and rowsWritten is populated.
    cursor.toArray();
    return { results: [], success: true, meta: { changes: cursor.rowsWritten } };
  }

  /**
   * Run several statements atomically.
   *
   * `sql.exec` inside a DO is synchronous and the whole call is a single
   * transaction, so a failure anywhere rolls the batch back. That is the
   * property D1's `batch` gave us and the one R2 could never provide.
   */
  async batch(statements: { sql: string; params: unknown[] }[]): Promise<SqlResult<never>[]> {
    this.ensureSchema();
    const out: SqlResult<never>[] = [];
    for (const s of statements) {
      const cursor = this.ctx.storage.sql.exec(s.sql, ...s.params);
      cursor.toArray();
      out.push({ results: [], success: true, meta: { changes: cursor.rowsWritten } });
    }
    return out;
  }

  /** Row counts, for the admin page and migration checks. */
  async stats(): Promise<Record<string, number>> {
    this.ensureSchema();
    const tables = [
      'devices', 'segments', 'metrics', 'app_usage', 'events',
      'telemetry', 'manual_status', 'admin', 'sessions', 'pair_codes',
      'notify_targets', 'notify_rules',
    ];
    const out: Record<string, number> = {};
    for (const t of tables) {
      const row = this.ctx.storage.sql.exec(`SELECT COUNT(*) AS n FROM ${t}`).one();
      out[t] = Number(row.n ?? 0);
    }
    return out;
  }

  /** Replace every row from an export. Used once, when migrating off D1. */
  async importAll(payload: Record<string, Record<string, unknown>[]>): Promise<Record<string, number>> {
    this.ensureSchema();
    const written: Record<string, number> = {};

    for (const [table, rows] of Object.entries(payload)) {
      // Table names come from our own exporter, never from a request body.
      if (!/^[a-z_]+$/.test(table)) continue;
      this.ctx.storage.sql.exec(`DELETE FROM ${table}`);
      written[table] = 0;
      for (const row of rows) {
        const cols = Object.keys(row);
        if (!cols.length) continue;
        const placeholders = cols.map(() => '?').join(', ');
        const values = cols.map((c) => row[c] as SqlStorageValue);
        this.ctx.storage.sql
          .exec(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${placeholders})`, ...values)
          .toArray();
        written[table] += 1;
      }
    }
    return written;
  }
}