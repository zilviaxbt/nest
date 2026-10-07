import { createHash } from "node:crypto";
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
/**
 * Upper bound on waiting for a pooled connection. Generous on purpose: it only
 * exists to make "the database is gone" a thrown error instead of an eternal
 * park (exported for the regression test).
 */
export const PG_ACQUIRE_TIMEOUT_MS = 30_000;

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
      // pg_stat_activity attribution: which ROLE owns a hot query stopped
      // being guesswork during the 2026-08-31 incident. NEST_ROLE matches
      // the pm2 process split (indexer | explorer | api).
      application_name: `nest-${process.env.NEST_ROLE ?? "unknown"}`,
      // pg-pool has NO default acquisition timeout: a caller queued for a
      // client while the server vanishes can wait FOREVER. 2026-09-20: the
      // box's hypervisor reboot killed every pooled connection at once and
      // the DEX live loop's in-flight write parked in the acquire queue —
      // two hours of zero ingestion inside a process whose other lifecycles
      // (on fresh clients) ran normally. Bounding the wait turns that park
      // into a thrown error, which every ingest loop already catches and
      // retries with backoff.
      connectionTimeoutMillis: PG_ACQUIRE_TIMEOUT_MS,
      // TCP keepalive so a connection over the WireGuard tunnel notices a
      // dead peer in seconds instead of the kernel's read-timeout minutes
      // (the 23:33 "read ETIMEDOUT" storms were exactly that discovery lag).
      keepAlive: true,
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
      // FINGERPRINT GATE (2026-08-25): the idempotent ALTERs take ACCESS
      // EXCLUSIVE even when they no-op, and while that request WAITS, every
      // reader of the table queues behind it. Under the post-move gap-drain
      // write storm that starved every boot: the api role crash-looped 80+
      // times and each attempt stalled the public site's tokens reads for the
      // whole lock wait. Restarts vastly outnumber schema changes, so the DDL
      // now runs only when the schema files' hash differs from the one stored
      // in schema_state — an unchanged boot touches no app table at all. When
      // the DDL does run (a real change), it fails lock waits fast
      // (lock_timeout) and retries into a gap instead of holding readers
      // hostage. lock_timeout is set AFTER the advisory acquisition — it
      // applies to advisory waits too, and queueing behind a peer's apply is
      // legitimate (first deploy of this fix: three roles restart into the
      // same new fingerprint at once; the winner applies, the queuers then
      // read the fresh marker and skip). To force a re-apply by hand:
      // DELETE FROM schema_state; — the next boot re-runs every file.
      const fingerprint = createHash("sha256");
      const files: Array<{ name: string; sql: string }> = [];
      for (const schemaFile of this.schemaFiles) {
        const schemaPath = join(__dirname, "..", "..", "db", "postgres", schemaFile);
        const sql = readFileSync(schemaPath, "utf8");
        files.push({ name: schemaFile, sql });
        fingerprint.update(schemaFile).update(" ").update(sql).update(" ");
      }
      const digest = fingerprint.digest("hex");
      const stateKey = this.schemaFiles.join("+");

      const client = await this.pool.connect();
      try {
        await client.query("SET statement_timeout = 0");
        await client.query(
          "SELECT pg_advisory_lock(hashtext('nest:schema:' || current_database()))",
        );
        // Tiny bookkeeping table, never touched by app queries — creating or
        // reading it cannot collide with serving load.
        await client.query(
          "CREATE TABLE IF NOT EXISTS schema_state (" +
            "store TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL)",
        );
        const current = await client.query<{ fingerprint: string }>(
          "SELECT fingerprint FROM schema_state WHERE store = $1",
          [stateKey],
        );
        if (current.rows[0]?.fingerprint === digest) {
          this.logger.info("Postgres schema current — DDL skipped", { store: stateKey });
        } else {
          await client.query(`SET lock_timeout = ${SCHEMA_LOCK_TIMEOUT_MS}`);
          for (const file of files) {
            for (let attempt = 1; ; attempt += 1) {
              try {
                await client.query(file.sql);
                break;
              } catch (err) {
                const lockBusy = (err as { code?: string }).code === "55P03";
                if (!lockBusy || attempt >= SCHEMA_LOCK_ATTEMPTS) throw err;
                const backoffMs =
                  SCHEMA_RETRY_BASE_MS * attempt + Math.floor(Math.random() * SCHEMA_RETRY_JITTER_MS);
                this.logger.warn("Schema apply hit lock contention; retrying", {
                  schema: file.name,
                  attempt,
                  backoffMs,
                });
                await new Promise((resolve) => setTimeout(resolve, backoffMs));
              }
            }
            this.logger.info("Postgres schema applied", { schema: file.name });
          }
          await client.query(
            "INSERT INTO schema_state (store, fingerprint, applied_at) VALUES ($1, $2, now()) " +
              "ON CONFLICT (store) DO UPDATE SET fingerprint = EXCLUDED.fingerprint, applied_at = EXCLUDED.applied_at",
            [stateKey, digest],
          );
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

  /**
   * Run `fn` on one pooled connection set up as a maintenance session, then
   * discard that connection (as the schema apply does): nothing it SETs can
   * leak into a serving connection, and a session-level advisory lock taken
   * inside dies with it. Statements run in autocommit unless `fn` sends
   * BEGIN itself.
   *
   * - application_name `applicationName`, so pg_stat_activity names the owner;
   * - idle_in_transaction_session_timeout 60 s: a transaction `fn` abandons
   *   cannot keep its locks;
   * - client_connection_check_interval 10 s: should this process die
   *   mid-statement, the server ends the backend instead of letting a
   *   statement such as DETACH ... CONCURRENTLY wait on for its full timeout.
   *   Linux, macOS and the BSDs support it; a server on another platform
   *   rejects any value but 0 (22023, seen on Windows), and the session then
   *   runs without it.
   *
   * The explorer partition manager (Plan A PR-3) is the one user.
   */
  public async withDedicatedSession<T>(applicationName: string, fn: (session: PgExecutor) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query(
        "SELECT set_config('application_name', $1, false), " +
          "set_config('idle_in_transaction_session_timeout', '60s', false)",
        [applicationName],
      );
      try {
        await client.query("SELECT set_config('client_connection_check_interval', '10s', false)");
      } catch (err) {
        if ((err as { code?: unknown }).code !== "22023") throw err;
      }
      return await fn(wrapExecutor(client));
    } finally {
      await client.query("SELECT pg_advisory_unlock_all()").catch(() => {});
      client.release(true);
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
