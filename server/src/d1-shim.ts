/**
 * A D1-shaped facade over the Store Durable Object.
 *
 * The project's queries are ordinary SQL and there are ~60 of them across
 * `db.ts`, `db-v2.ts` and `archive.ts`. Rather than rewrite each one against a
 * new interface, this exposes exactly the subset of the D1 API those files use:
 *
 *   env.DB.prepare(sql).bind(a, b).run() / .first() / .all()
 *   env.DB.batch([stmt, stmt])
 *
 * so the SQL, the result shapes and every call site stay as they are. Only the
 * transport underneath changes — from a network call to D1, to an RPC into a
 * Durable Object holding the same SQLite.
 */

import type { Env } from './types';
import type { Store } from './store';

/** The object name is fixed: this project is a single tenant by design. */
const STORE_NAME = 'main';

type Params = unknown[];

/** Minimal structural type of what the code actually awaits. */
interface RunResult {
  success: boolean;
  meta: { changes: number };
}
interface AllResult<T> {
  results: T[];
  success: boolean;
  meta: { changes: number };
}

/**
 * A prepared statement that has not been bound yet.
 *
 * Mirrors `D1PreparedStatement` for the methods in use. Each terminal call is
 * one RPC; the object is immutable, so binding twice is safe.
 */
class Statement {
  constructor(
    private readonly stub: DurableObjectStub<Store>,
    readonly sql: string,
    readonly params: Params = [],
  ) {}

  bind(...params: Params): Statement {
    return new Statement(this.stub, this.sql, params);
  }

  async run(): Promise<RunResult> {
    return await this.stub.run(this.sql, this.params);
  }

  async first<T = Record<string, unknown>>(): Promise<T | null> {
    return (await this.stub.first(this.sql, this.params)) as T | null;
  }

  async all<T = Record<string, unknown>>(): Promise<AllResult<T>> {
    return (await this.stub.all(this.sql, this.params)) as AllResult<T>;
  }
}

/** The facade itself. */
class Database {
  constructor(private readonly stub: DurableObjectStub<Store>) {}

  prepare(sql: string): Statement {
    return new Statement(this.stub, sql);
  }

  /**
   * Atomic batch.
   *
   * The Store executes these in one synchronous pass inside a single DO call,
   * which gives the all-or-nothing behaviour the code relies on (closing a
   * segment and opening the next must not half-apply).
   */
  async batch(statements: Statement[]): Promise<RunResult[]> {
    return await this.stub.batch(statements.map((s) => ({ sql: s.sql, params: s.params })));
  }
}

/**
 * Build an `Env` whose `DB` is the object-backed facade.
 *
 * Call this once per request; the stub is cheap to obtain and caching it across
 * requests would tie a Worker invocation to a DO instance that may be evicted.
 */
export function withDatabase(env: Env): Env {
  const stub = env.STORE.get(env.STORE.idFromName(STORE_NAME));
  return { ...env, DB: new Database(stub) as unknown as D1Database };
}