import { readFileSync } from "node:fs";
import { join } from "node:path";

import { Pool, types } from "pg";
import type { PoolClient } from "pg";

import type { ILogger } from "../interfaces";

// BIGINT (OID 20) -> JS number. The app treats block numbers / unix-second
// timestamps / counts as `number` everywhere (matching the better-sqlite3 driver,
// which returns INTEGER as number). For this chain these stay well within
// Number.MAX_SAFE_INTEGER. Without this, pg returns BIGINT as a string and every
// numeric comparison silently breaks. Registered once at module load.
// Clamp absurd values (corrupted tx_count aggregates) so UI never shows 1e17.
types.setTypeParser(20, (v: string): number => {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  if (Math.abs(n) > Number.MAX_SAFE_INTEGER) return Number.MAX_SAFE_INTEGER;
  return n;
});

/**
 * A thing that can run a parameterized query — satisfied by both a `pg.Pool`
 * (autocommit, connection-per-call) and a `pg.PoolClient` (a single pinned
 * connection used for an explicit BEGIN/COMMIT). Repositories take one of these
 * so the same code path runs inside or outside a transaction.
 */
export interface PgExecutor {
  query<T = Record<string, unknown>>(
    text: string,
    params?: readonly unknown[],
  ): Promise<{ rows: T[]; rowCount: number | null }>;
}

/** Wrap a raw pg `Pool` or `PoolClient` as a driver-agnostic {@link PgExecutor}. */
function wrapExecutor(q: Pool | PoolClient): PgExecutor {
  return {
    async query<T = Record<string, unknown>>(text: string, params?: readonly unknown[]) {
      const res = await q.query(text, params as unknown[]);
      return { rows: res.rows as T[], rowCount: res.rowCount };
    },
  };
}

export interface PgDatabaseOptions {
  /**
   * Apply the schema file on {@link PgDatabase.init}. The writer roles
   * (indexer/explorer/all) own the schema; a read-only API role can skip it.
   * Defaults to true.
   */
  readonly migrate?: boolean;
  /** Max pooled connections. Defaults to 10. */
  readonly maxConnections?: number;
  /**
   * Per-connection `statement_timeout` in ms. API roles should set a short
   * timeout so one bad query can't wedge the pool. Writers typically leave this
   * unset (or high) for long backfills.
   */
  readonly statementTimeoutMs?: number;
  /**
   * Schema file (under `backend/db/postgres/`) applied on init when `migrate`.
   * Defaults to `schema-explorer.sql`; the DEX store passes `schema-dex.sql`.
   */
  readonly schemaFile?: string;
  /**
   * Additional schema files (same directory, same idempotent style) applied
   * after `schemaFile` on init when `migrate`. The explorer role passes
   * `["schema-alerts.sql"]` so the alerts tables ride the same boot DDL; the
   * api role skips migration entirely and stays DDL-free.
   */
  readonly extraSchemaFiles?: readonly string[];
}

/**
 * Owns the Postgres connection pool for the explorer's normalized-chain tables.
 *
 * This is the Postgres analogue of {@link Database} (SQLite), used only when
 * `EXPLORER_DB_BACKEND=postgres`. The DEX analytics tables always stay on SQLite;
 * only the write-heavy explorer dataset moves here to escape SQLite's
 * single-writer WAL lock contention.
 *
 * SEAM RULE (same as SQLite): the raw pool never escapes the repository layer.
 */
/** How long one schema statement may WAIT for a relation lock before retrying. */
const SCHEMA_LOCK_TIMEOUT_MS = 4_000;
/** Lock-contention retries per schema file before giving up loudly. */
const SCHEMA_LOCK_ATTEMPTS = 8;
const SCHEMA_RETRY_BASE_MS = 1_500;
const SCHEMA_RETRY_JITTER_MS = 1_500;

export class PgDatabase {
  public readonly pool: Pool;
  /** The pool as a driver-agnostic executor (autocommit). */
  public readonly exec: PgExecutor;
  private readonly logger: ILogger;
  private readonly migrateOnInit: boolean;
  private readonly schemaFiles: readonly string[];

  constructor(connectionString: string, logger: ILogger, options: PgDatabaseOptions = {}) {
    this.logger = logger.child("pg");
    this.migrateOnInit = options.migrate ?? true;
    this.schemaFiles = [options.schemaFile ?? "schema-explorer.sql", ...(options.extraSchemaFiles ?? [])];
    this.pool = new Pool({
      connectionString,
      max: options.maxConnections ?? 10,
    });
    this.exec = wrapExecutor(this.pool);
    const statementTimeoutMs = options.statementTimeoutMs;
    this.pool.on("connect", (client) => {
      if (statementTimeoutMs != null && statementTimeoutMs > 0) {
        void client.query(`SET statement_timeout = ${Math.floor(statementTimeoutMs)}`);
      }
      // Per-CLIENT error listener, and it is load-bearing: pool.on("error")
      // below only covers IDLE clients. A client that is CHECKED OUT when the
      // server dies (e.g. mid-withTransaction during a Postgres crash-recovery
      // cycle, or a WireGuard tunnel flap once the RPC moves onto it) emits
      // 'error' on itself — and an unhandled 'error' event kills the whole
      // Node process. That is exactly how the explorer role died silently on
      // 2026-08-10 (17 backend crashes that day; each one took the role down
      // with "Error: Connection terminated unexpectedly" from node:events).
      // The in-flight query still rejects and callers handle that rejection;
      // this listener only stops the EVENT from being fatal.
      client.on("error", (err) => {
        this.logger.error("pg client error (connection dropped)", {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    });
    // A pool-level error (e.g. an idle client dropped by the server) must not crash
    // the process; pg emits it here so it isn't an unhandled 'error' event.
    this.pool.on("error", (err) => {
      this.logger.error("pg pool error", { error: err instanceof Error ? err.message : String(err) });
    });
  }

  /**
   * Verify connectivity and (optionally) apply the schema.
   *
   * Retries on transient connect failures (ECONNREFUSED / recovery mode) so a
   * machine reboot — where Docker Desktop lags behind `npm run dev` — doesn't
   * take down the whole role-split fleet.
   */
  public async init(): Promise<void> {
    await this.waitForConnectivity();
    if (this.migrateOnInit) {
      // Schema files live at backend/db/postgres/ relative to this module
      // (backend/src/database in dev, backend/dist/database when compiled — both
      // resolve to backend/ via ../..). Applied in order; all idempotent DDL.
      //
      // Serialized under an advisory lock: with every role applying schema
      // (the fix for reads shipping in the same commit as the DDL they need,
      // then 42703ing when a non-migrating role restarted first), concurrent
      // role boots must not race the CREATE/ALTER statements. The lock is
      // session-scoped, so it lives on one dedicated connection.
      //
      // The schema session gets its OWN timeout discipline, overriding the
      // pool's on-connect statement_timeout (the api role sets 8s for serving
      // reads — a budget the boot DDL cannot meet under write load):
      //  - statement_timeout=0: waiting on the advisory lock or running the
      //    files is legitimate work, however long the box takes tonight.
      //  - lock_timeout: the idempotent ALTERs take ACCESS EXCLUSIVE even when
      //    they no-op, and while that request WAITS, every reader of the table
      //    queues behind it. 2026-08-25: under the gap-drain write storm the
      //    api role crash-looped 80× on this — each attempt held the tokens
      //    read queue hostage for its whole statement_timeout, stalling the
      //    public site. Failing the lock wait fast and retrying in a gap is
      //    strictly better on both axes.
      const client = await this.pool.connect();
      try {
        await client.query("SET statement_timeout = 0");
        await client.query(`SET lock_timeout = ${SCHEMA_LOCK_TIMEOUT_MS}`);
        await client.query(
          "SELECT pg_advisory_lock(hashtext('nest:schema:' || current_database()))",
        );
        for (const schemaFile of this.schemaFiles) {
          const schemaPath = join(__dirname, "..", "..", "db", "postgres", schemaFile);
          const sql = readFileSync(schemaPath, "utf8");
          for (let attempt = 1; ; attempt += 1) {
            try {
              await client.query(sql);
              break;
            } catch (err) {
              const lockBusy = (err as { code?: string }).code === "55P03";
              if (!lockBusy || attempt >= SCHEMA_LOCK_ATTEMPTS) throw err;
              const backoffMs =
                SCHEMA_RETRY_BASE_MS * attempt + Math.floor(Math.random() * SCHEMA_RETRY_JITTER_MS);
              this.logger.warn("Schema apply hit lock contention; retrying", {
                schema: schemaFile,
                attempt,
                backoffMs,
              });
              await new Promise((resolve) => setTimeout(resolve, backoffMs));
            }
          }
          this.logger.info("Postgres schema applied", { schema: schemaFile });
        }
      } finally {
        await client.query("SELECT pg_advisory_unlock_all()").catch(() => {});
        // Discard rather than reuse: this session carries schema-only timeout
        // settings that must never leak into a serving connection.
        client.release(true);
      }
    }
    this.logger.info("Postgres ready", { migrated: this.migrateOnInit });
  }

  /** Poll `SELECT 1` until the pool answers or the wait window expires. */
  private async waitForConnectivity(): Promise<void> {
    const deadline = Date.now() + PG_CONNECT_WAIT_MS;
    let attempt = 0;
    let lastErr: unknown;
    while (Date.now() < deadline) {
      attempt += 1;
      try {
        await this.pool.query("SELECT 1");
        if (attempt > 1) {
          this.logger.info("Postgres became reachable", { attempt });
        }
        return;
      } catch (err) {
        lastErr = err;
        if (!isTransientPgConnectError(err)) throw err;
        const waitMs = Math.min(5_000, 500 * attempt);
        this.logger.warn("Postgres not ready — retrying", {
          attempt,
          waitMs,
          error: err instanceof Error ? err.message : String(err),
        });
        await sleep(waitMs);
      }
    }
    throw lastErr instanceof Error
      ? lastErr
      : new Error(`Postgres unreachable after ${PG_CONNECT_WAIT_MS}ms`);
  }

  /** Run a query on the pool and return the rows. */
  public async query<T extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    params?: readonly unknown[],
  ): Promise<T[]> {
    const res = await this.pool.query<T>(text, params as unknown[]);
    return res.rows;
  }

  /** Run a write on the pool and return the affected row count. */
  public async run(text: string, params?: readonly unknown[]): Promise<number> {
    const res = await this.pool.query(text, params as unknown[]);
    return res.rowCount ?? 0;
  }

  /**
   * Run `fn` on a single pooled client wrapped in BEGIN/COMMIT (ROLLBACK on
   * throw). Lets a caller batch many writes into one transaction — the Postgres
   * equivalent of the SQLite batched-write optimization in the core indexer.
   */
  public async withTransaction<T>(fn: (exec: PgExecutor) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const out = await fn(wrapExecutor(client));
      await client.query("COMMIT");
      return out;
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch {
        /* best-effort; the client is being discarded anyway */
      }
      throw err;
    } finally {
      client.release();
    }
  }

  public async close(): Promise<void> {
    await this.pool.end();
    this.logger.info("Postgres closed");
  }
}

/** How long {@link PgDatabase.init} will wait for Postgres to accept connections. */
const PG_CONNECT_WAIT_MS = 90_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Connection / recovery errors that usually clear once Docker finishes booting. */
function isTransientPgConnectError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const code =
    err && typeof err === "object" && "code" in err
      ? String((err as { code?: unknown }).code ?? "")
      : "";
  return (
    code === "ECONNREFUSED" ||
    code === "ENOTFOUND" ||
    code === "ECONNRESET" ||
    code === "ETIMEDOUT" ||
    code === "57P03" || // cannot_connect_now (recovery / starting up)
    /ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|recovery mode|not yet accepting connections|the database system is starting up/i.test(
      msg,
    )
  );
}
