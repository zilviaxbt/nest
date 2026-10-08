import { execFile, type ExecFileException } from "node:child_process";
import { resolve as resolvePath } from "node:path";

import type { Client, Pool, PoolClient, QueryConfig } from "pg";

import type { Database } from "../database/Database";
import type { PgDatabase } from "../database/PgDatabase";

/**
 * Read-only SQL console for Nest Ops (Redash-lite).
 *
 * OPS-ONLY SEAM EXCEPTION: this is the sole monitoring-scoped place that runs
 * ad-hoc SQL against the raw SQLite / Postgres handles. Product API, indexers,
 * and repositories must NOT import or reuse this — keep the repo seam intact.
 *
 * Isolation is the control; the keyword and name checks in assertSafeSelect
 * are defense in depth, and a determined author can outwit a regex.
 * - Postgres: one statement per query, sent over the extended protocol, on a
 *   session of its own: the SELECT-only MONITOR_*_PG_URL login when one is
 *   configured, else a client checked out of the writer's pool. The session
 *   runs inside BEGIN READ ONLY with statement, lock and idle timeouts. Its
 *   transaction is always rolled back and the session is destroyed, so no
 *   write, setting or session lock outlives the query.
 * - SQLite: a child process with its own read-only connection, killed on
 *   timeout, so a runaway statement cannot freeze the indexer's event loop.
 * - Both: an outer LIMIT that no LIMIT inside the query can lift caps the
 *   result's rows, an output budget caps its bytes, and one query per source
 *   runs at a time.
 */

export type SqlSourceId = "sqlite" | "dex-pg" | "explorer-pg";

export interface SqlSourceInfo {
  id: SqlSourceId;
  label: string;
  backend: "sqlite" | "postgres";
}

export interface SqlTableInfo {
  name: string;
  rowCount: number | null;
}

export interface SqlColumnInfo {
  name: string;
  type: string;
}

export interface SqlQueryResult {
  columns: string[];
  rows: Array<Record<string, string | number | boolean | null>>;
  rowCount: number;
  truncated: boolean;
  elapsedMs: number;
  sql: string;
}

const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 1000;
/** Statement budget for one console query on either backend (the pre-isolation value, unchanged). */
const QUERY_TIMEOUT_MS = 5000;
/** A console statement gives up on a lock after this long instead of queueing behind DDL. */
export const LOCK_TIMEOUT_MS = 1000;
/**
 * The server ends a console session left idle inside its transaction for this
 * long, so a stalled indexer event loop cannot keep a finished statement's
 * read locks (which would hold up the partition manager's DDL).
 */
const IDLE_IN_TRANSACTION_TIMEOUT_MS = 30_000;
/** Client-side margin past the statement budget before a silent connection is given up on. */
const CLIENT_DEADLINE_GRACE_MS = 5000;
/** application_name in pg_stat_activity while a console statement runs. */
export const CONSOLE_APPLICATION_NAME = "nest-monitor-sql";
/** Heap ceiling of the SQLite child process, MB. */
const SQLITE_CHILD_HEAP_MB = 64;
/** Most bytes the SQLite child may answer with. */
const SQLITE_OUTPUT_BUDGET_BYTES = 4 * 1024 * 1024;
/**
 * Most bytes a Postgres session may answer with. Its rows land in the
 * indexer's own heap, but on the box SELECT * FROM pg_stat_statements at the
 * default 200 rows already answers about 4 MB, so this leaves that read room.
 */
export const PG_OUTPUT_BUDGET_BYTES = 8 * 1024 * 1024;

/**
 * The Postgres sidebar: plain tables and partitioned parents, never their
 * partitions (Explorer Plan A would otherwise list every leaf of the four
 * explorer history tables). A plain table shows its reltuples; a
 * partitioned parent the sum over its attached, not detach-pending
 * partitions' reltuples. Catalog rows only: no partition is opened, so the
 * sidebar can never queue behind a DETACH (amendment A2). A table detached
 * and awaiting its drop is no longer a partition and shows as a table.
 */
export const PG_LIST_TABLES_SQL = `SELECT c.relname AS table_name,
       CASE WHEN c.relkind = 'p' THEN
              (SELECT COALESCE(SUM(GREATEST(ch.reltuples, 0)), 0)::bigint
                 FROM pg_inherits i JOIN pg_class ch ON ch.oid = i.inhrelid
                WHERE i.inhparent = c.oid AND NOT i.inhdetachpending)
            WHEN c.reltuples < 0 THEN NULL
            ELSE round(c.reltuples)::bigint END AS row_count
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND NOT c.relispartition
 ORDER BY c.relname`;

/**
 * Whether the MONITOR_*_PG_URL login is what its name promises: one row
 * holding current_user, and `privileged` true when the login is a superuser
 * or holds any other role attribute, belongs to pg_signal_backend or a
 * server-file role, holds any table write privilege, or can CREATE in a
 * schema. Runs inside the console's own transaction on every query, so a
 * grant made later is caught on the next one.
 */
export const MONITOR_LOGIN_CHECK_SQL = `
        SELECT current_user AS name,
          (r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls
           OR pg_has_role(current_user, 'pg_signal_backend', 'MEMBER')
           OR pg_has_role(current_user, 'pg_read_server_files', 'MEMBER')
           OR pg_has_role(current_user, 'pg_write_server_files', 'MEMBER')
           OR pg_has_role(current_user, 'pg_execute_server_program', 'MEMBER')
           OR EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
             WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
               AND c.relkind IN ('r','p','v','m','f')
               AND has_table_privilege(current_user, c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'))
           OR EXISTS (SELECT 1 FROM pg_namespace n WHERE n.nspname NOT LIKE 'pg_%'
             AND n.nspname <> 'information_schema' AND has_schema_privilege(current_user, n.oid, 'CREATE')))
          AS privileged FROM pg_roles r WHERE r.rolname = current_user`;

const FORBIDDEN =
  /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|ATTACH|DETACH|PRAGMA|REPLACE|VACUUM|REINDEX|GRANT|REVOKE|COPY|TRUNCATE|CALL|EXECUTE|DO)\b/i;
/**
 * Functions refused by name: what a READ ONLY transaction does not stop and a
 * rollback cannot undo when the session runs as the writer login (a superuser
 * on the box). That covers signals, configuration and log control, server
 * files, WAL, backup and replication-slot control, statistics resets, remote
 * links and advisory locks, plus the functions that execute a query string,
 * which would reopen every other name here. A session advisory lock outlives
 * the ROLLBACK until the session is destroyed, and the keys are shared with
 * the indexer: every role's schema apply waits on its key with no timeout.
 */
const SIDE_EFFECT_FUNCTION = new RegExp(
  `\\b(?:${[
    "set_config",
    "pg_terminate_backend",
    "pg_cancel_backend",
    "pg_reload_conf",
    "pg_rotate_logfile",
    "pg_log_backend_memory_contexts",
    "pg_promote",
    "pg_switch_wal",
    "pg_create_restore_point",
    "pg_backup_start",
    "pg_backup_stop",
    "pg_wal_replay_\\w+",
    "pg_stat_reset\\w*",
    "pg_stat_statements_reset",
    "pg_read_file",
    "pg_read_binary_file",
    "pg_write_file",
    "pg_file_\\w+",
    "pg_ls_\\w+",
    "pg_stat_file",
    "lo_import",
    "lo_export",
    "pg_(?:create|drop|copy)_\\w*replication_slot",
    "pg_replication_slot_advance",
    "pg_logical_\\w+",
    "pg_replication_origin_\\w+",
    "pg_(?:try_)?advisory_\\w+",
    "dblink\\w*",
    "query_to_xml\\w*",
    "cursor_to_xml\\w*",
    "ts_stat",
    "ts_rewrite",
  ].join("|")})\\b`,
  "i",
);
/** The catalogs that hold password hashes (superuser-readable, so readable on the writer login). */
const PASSWORD_CATALOG = /\b(?:pg_authid|pg_shadow)\b/i;
/** U&"…" and U&'…' spell any name in escapes, which would walk past the name checks above. */
const UNICODE_ESCAPE = /\bU&["']/i;
const SELECT_INTO = /\bINTO\b\s+(?:TEMP|TEMPORARY|TABLE|["`\w])/i;

function stripComments(sql: string): string {
  // Remove /* */ then -- line comments (naive but fine for ops console).
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\n\r]*/g, " ");
}

function normalizeSql(sql: string): string {
  return stripComments(sql).trim().replace(/;+\s*$/, "");
}

function assertSafeSelect(sql: string): void {
  if (!sql) throw new Error("empty query");
  if (sql.includes(";")) throw new Error("multiple statements are not allowed");
  if (FORBIDDEN.test(sql)) throw new Error("only SELECT / WITH / EXPLAIN queries are allowed");
  if (SIDE_EFFECT_FUNCTION.test(sql)) throw new Error("side-effect functions are not allowed");
  if (PASSWORD_CATALOG.test(sql)) throw new Error("password catalogs are not allowed");
  if (UNICODE_ESCAPE.test(sql)) throw new Error("Unicode escapes (U&) are not allowed");
  if (SELECT_INTO.test(sql)) throw new Error("SELECT INTO is not allowed");
  if (!/^(SELECT|WITH|EXPLAIN)\b/i.test(sql)) {
    throw new Error("query must start with SELECT, WITH, or EXPLAIN");
  }
}

function clampLimit(raw: unknown): number {
  const n = typeof raw === "number" ? raw : Number.parseInt(String(raw ?? DEFAULT_LIMIT), 10);
  if (!Number.isFinite(n)) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, Math.max(1, Math.floor(n)));
}

/**
 * Cap the outer result, regardless of literal or subquery LIMIT clauses: the
 * statement becomes a subquery under the console's own LIMIT, one row past
 * the cap so packRows can report truncation. EXPLAIN cannot be a subquery and
 * runs as written; it answers with the plan, whose length the plan bounds,
 * and packRows still cuts it at the cap.
 */
function ensureLimit(sql: string, limit: number): string {
  if (/^EXPLAIN\b/i.test(sql)) return sql;
  return `SELECT * FROM (${sql}\n) AS nest_console_result LIMIT ${limit + 1}`;
}

function serializeCell(value: unknown): string | number | boolean | null {
  if (value == null) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "boolean") return value;
  if (typeof value === "string") return value;
  if (Buffer.isBuffer(value)) return `[blob ${value.length} bytes]`;
  if (value instanceof Uint8Array) return `[blob ${value.byteLength} bytes]`;
  if (value instanceof Date) return value.toISOString();
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function quoteIdentSqlite(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error("invalid table name");
  }
  return `"${name}"`;
}

/**
 * Opens every Postgres console session, in one simple-protocol round trip of
 * our own fixed text. READ ONLY makes nextval, setval and every write fail,
 * even inside a function. The timeouts are SET LOCAL, so they end with the
 * transaction, and application_name lets pg_stat_activity tell a console
 * statement from the indexer's own work.
 */
export function consoleSessionSetupSql(timeoutMs: number): string {
  return [
    "BEGIN READ ONLY",
    `SET LOCAL statement_timeout = ${timeoutMs}`,
    `SET LOCAL lock_timeout = ${LOCK_TIMEOUT_MS}`,
    `SET LOCAL idle_in_transaction_session_timeout = ${IDLE_IN_TRANSACTION_TIMEOUT_MS}`,
    `SET LOCAL application_name = '${CONSOLE_APPLICATION_NAME}'`,
  ].join("; ");
}

/** QueryConfig fields that pg 8.22 honours and @types/pg 8.20 does not declare. */
interface ConsoleQueryConfig extends QueryConfig {
  /** "extended" sends Parse/Bind/Execute, and the server then accepts exactly one statement. */
  readonly queryMode?: "extended";
  /** Client-side deadline, so a connection that stops answering cannot hold the console past it. */
  readonly query_timeout: number;
}

/** Where one source's console sessions come from. */
interface PgTarget {
  readonly pool: Pool;
  /** The source's writer store, whose login the monitor login must differ from. */
  readonly writer: PgDatabase;
  /** Set when the session comes from a MONITOR_*_PG_URL login rather than the writer's pool. */
  readonly monitorEnv?: "MONITOR_DEX_PG_URL" | "MONITOR_EXPLORER_PG_URL";
}

export interface SqlConsoleOptions {
  /**
   * Stores opened on MONITOR_DEX_PG_URL / MONITOR_EXPLORER_PG_URL: a login
   * distinct from the writer that holds only SELECT. A source with one runs
   * console statements there, and refuses them if that login turns out to be
   * the writer's or to hold more than SELECT. A source without one runs them
   * on a client checked out of the writer's own pool.
   */
  readonly dexMonitorDb?: PgDatabase;
  readonly explorerMonitorDb?: PgDatabase;
  /** Statement budget in ms, both backends (tests shorten it). */
  readonly timeoutMs?: number;
  /** Scrubs the configured monitor URLs out of an error message before it leaves the console. */
  readonly redact?: (text: string) => string;
}

// Runs in a separately killable process: synchronous SQLite must never occupy
// the indexer event loop. No schema writes, mutable shared handle or extensions.
// It always answers one JSON envelope, { rows } or { error }, so a statement's
// own failure ("no such table") reaches the operator as SQLite wrote it, and a
// failed exit means the process itself died. Cells are flattened here the way
// serializeCell would: a blob travels as its length, not as its bytes.
const SQLITE_QUERY_CHILD = `
const fs = require('node:fs');
const input = JSON.parse(fs.readFileSync(0, 'utf8'));
let db;
try {
  const Sqlite = require(input.module);
  db = new Sqlite(input.path, { readonly: true, fileMustExist: true });
  db.pragma('query_only = ON');
  const stmt = db.prepare(input.sql);
  if (!stmt.readonly) throw new Error('only read-only statements are allowed');
  const rows = [];
  for (const row of stmt.iterate()) {
    const out = {};
    for (const key of Object.keys(row)) {
      const value = row[key];
      out[key] = Buffer.isBuffer(value) ? '[blob ' + value.length + ' bytes]'
        : typeof value === 'bigint' ? value.toString()
        : typeof value === 'number' && !Number.isFinite(value) ? String(value)
        : value;
    }
    rows.push(out);
    if (rows.length >= input.maxRows) break;
  }
  process.stdout.write(JSON.stringify({ rows }));
} catch (err) {
  process.stdout.write(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
} finally {
  if (db) db.close();
}
`;

/** A result past its backend's output budget, in the operator's terms. */
function outputBudgetError(budgetBytes: number, cause?: unknown): Error {
  return new Error(
    `query result exceeded the console's ${budgetBytes / (1024 * 1024)} MB output budget; select fewer or narrower columns`,
    cause === undefined ? undefined : { cause },
  );
}

/** Why the SQLite child failed, when it did not answer with an envelope. */
function sqliteChildFailure(error: ExecFileException, stderr: string, timeoutMs: number): Error {
  if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return outputBudgetError(SQLITE_OUTPUT_BUDGET_BYTES, error);
  if (error.killed) return new Error(`query timed out after ${timeoutMs}ms`, { cause: error });
  const detail = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  return new Error(`SQLite query process failed${detail ? `: ${detail.slice(0, 300)}` : ""}`, { cause: error });
}

/** Counts what one console session's server sends. */
interface OutputMeter {
  /** True once the answers passed the budget; the session is then being ended. */
  readonly exceeded: () => boolean;
  /** Stops counting. */
  readonly stop: () => void;
}

/**
 * node-pg holds a whole result, and a whole row however wide, before it hands
 * anything back, so the outer LIMIT bounds rows but not bytes: one array_agg
 * or json_agg row could land hundreds of MB in the indexer's heap. The meter
 * counts the bytes arriving on the session's socket and, past the budget,
 * ends the client. With a query in flight pg then destroys the socket (its
 * own path for a hung query), which fails the query without a client error
 * event. A session it cannot meter is refused before anything is sent.
 */
function meterOutput(client: PoolClient, budgetBytes: number): OutputMeter {
  const pgClient = client as Partial<Pick<Client, "connection" | "end">>;
  const stream = pgClient.connection?.stream;
  if (typeof stream?.on !== "function" || typeof pgClient.end !== "function") {
    throw new Error("the SQL console cannot meter this Postgres session's output, so it does not run the query");
  }
  let received = 0;
  let exceeded = false;
  const onData = (chunk: Buffer): void => {
    received += chunk.length;
    if (exceeded || received <= budgetBytes) return;
    exceeded = true;
    try {
      void pgClient.end?.().catch(() => undefined);
    } catch {
      /* release(true) still destroys the session. */
    }
  };
  stream.on("data", onData);
  return {
    exceeded: () => exceeded,
    stop: () => {
      stream.removeListener("data", onData);
    },
  };
}

export class SqlConsole {
  /** Sources with a console query in flight: one at a time each. */
  private readonly running = new Set<SqlSourceId>();

  constructor(
    private readonly sqlite: Database,
    private readonly dexPg?: PgDatabase,
    private readonly explorerPg?: PgDatabase,
    private readonly options: SqlConsoleOptions = {},
  ) {}

  public listSources(): SqlSourceInfo[] {
    const out: SqlSourceInfo[] = [
      { id: "sqlite", label: "SQLite (nest.db)", backend: "sqlite" },
    ];
    if (this.dexPg) {
      out.push({ id: "dex-pg", label: "DEX Postgres", backend: "postgres" });
    }
    if (this.explorerPg) {
      out.push({ id: "explorer-pg", label: "Explorer Postgres", backend: "postgres" });
    }
    return out;
  }

  public async listTables(source: SqlSourceId): Promise<SqlTableInfo[]> {
    if (source === "sqlite") return this.listSqliteTables();
    const pg = this.pgFor(source);
    // Single catalog query — avoid N+1 round-trips that stall the sidebar.
    const rows = await pg.query<{ table_name: string; row_count: string | number | null }>(PG_LIST_TABLES_SQL);
    return rows.map((r) => {
      const n = r.row_count == null ? null : Number(r.row_count);
      return {
        name: r.table_name,
        rowCount: n != null && Number.isFinite(n) ? n : null,
      };
    });
  }

  public async describeTable(source: SqlSourceId, table: string): Promise<SqlColumnInfo[]> {
    if (source === "sqlite") {
      const safe = quoteIdentSqlite(table);
      const rows = this.sqlite.db.prepare(`PRAGMA table_info(${safe})`).all() as Array<{
        name: string;
        type: string;
      }>;
      return rows.map((r) => ({ name: r.name, type: r.type || "ANY" }));
    }
    const pg = this.pgFor(source);
    // Validate name against catalog before interpolating.
    const exists = await pg.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name = $1`,
      [table],
    );
    if (!exists[0]) throw new Error(`unknown table: ${table}`);
    const cols = await pg.query<{ column_name: string; data_type: string }>(
      `SELECT column_name, data_type
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = $1
       ORDER BY ordinal_position`,
      [table],
    );
    return cols.map((c) => ({ name: c.column_name, type: c.data_type }));
  }

  public async query(source: SqlSourceId, rawSql: string, rawLimit?: unknown): Promise<SqlQueryResult> {
    const limit = clampLimit(rawLimit);
    const normalized = normalizeSql(rawSql);
    assertSafeSelect(normalized);
    const sql = ensureLimit(normalized, limit);
    const target = source === "sqlite" ? undefined : this.pgTarget(source);
    // A token holder firing queries in parallel must not be able to take a
    // writer connection per query from the indexer, or a 64 MB child process
    // per query on the node VM.
    if (this.running.has(source)) {
      throw new Error("another SQL console query is still running on this source; try again when it finishes");
    }
    this.running.add(source);
    const started = Date.now();
    try {
      return target ? await this.queryPg(target, sql, limit, started) : await this.querySqlite(sql, limit, started);
    } finally {
      this.running.delete(source);
    }
  }

  /** Helper used by the UI when clicking a table. */
  public browseSql(table: string, limit = 100): string {
    const safe = quoteIdentSqlite(table); // same identifier rules for both
    return `SELECT * FROM ${safe} LIMIT ${clampLimit(limit)}`;
  }

  private get timeoutMs(): number {
    return this.options.timeoutMs ?? QUERY_TIMEOUT_MS;
  }

  private pgFor(source: SqlSourceId): PgDatabase {
    if (source === "dex-pg") {
      if (!this.dexPg) throw new Error("DEX Postgres is not configured");
      return this.dexPg;
    }
    if (source === "explorer-pg") {
      if (!this.explorerPg) throw new Error("Explorer Postgres is not configured");
      return this.explorerPg;
    }
    throw new Error(`unknown source: ${source}`);
  }

  private pgTarget(source: SqlSourceId): PgTarget {
    const writer = this.pgFor(source);
    const monitor = source === "dex-pg" ? this.options.dexMonitorDb : this.options.explorerMonitorDb;
    if (!monitor) return { pool: writer.pool, writer };
    return {
      pool: monitor.pool,
      writer,
      monitorEnv: source === "dex-pg" ? "MONITOR_DEX_PG_URL" : "MONITOR_EXPLORER_PG_URL",
    };
  }

  private listSqliteTables(): SqlTableInfo[] {
    // Skip COUNT(*) — large tables (swaps / transfers) would block the sidebar.
    const names = this.sqlite.db
      .prepare(
        `SELECT name FROM sqlite_master
         WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
         ORDER BY name`,
      )
      .all() as Array<{ name: string }>;
    return names.map((r) => ({ name: r.name, rowCount: null }));
  }

  private async querySqlite(sql: string, limit: number, started: number): Promise<SqlQueryResult> {
    const name = this.sqlite.db.name;
    if (!name || name === ":memory:") throw new Error("SQL console requires a file-backed SQLite database");
    const path = resolvePath(name);
    const timeoutMs = this.timeoutMs;
    const rows = await new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
      const child = execFile(
        process.execPath,
        [`--max-old-space-size=${SQLITE_CHILD_HEAP_MB}`, "-e", SQLITE_QUERY_CHILD],
        { timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: SQLITE_OUTPUT_BUDGET_BYTES, windowsHide: true },
        (error, stdout, stderr) => {
          if (error) {
            reject(sqliteChildFailure(error, stderr, timeoutMs));
            return;
          }
          let envelope: { rows?: unknown; error?: unknown };
          try {
            envelope = JSON.parse(stdout) as { rows?: unknown; error?: unknown };
          } catch (parseError) {
            reject(new Error("SQLite query process returned unreadable output", { cause: parseError }));
            return;
          }
          if (typeof envelope.error === "string") {
            reject(new Error(envelope.error));
            return;
          }
          resolve(Array.isArray(envelope.rows) ? (envelope.rows as Array<Record<string, unknown>>) : []);
        },
      );
      child.stdin?.on("error", () => { /* execFile reports child termination. */ });
      child.stdin?.end(JSON.stringify({ path, sql, maxRows: limit + 1, module: require.resolve("better-sqlite3") }));
    });
    return this.packRows(rows, limit, started, sql);
  }

  private async queryPg(target: PgTarget, sql: string, limit: number, started: number): Promise<SqlQueryResult> {
    let client: PoolClient;
    try {
      client = await target.pool.connect();
    } catch (err) {
      throw this.describePgError(err);
    }
    let meter: OutputMeter | undefined;
    try {
      meter = meterOutput(client, PG_OUTPUT_BUDGET_BYTES);
      await client.query(this.statement(consoleSessionSetupSql(this.timeoutMs)));
      if (target.monitorEnv) await this.assertMonitorLogin(client, target);
      const res = await client.query(this.statement(sql, true));
      if (meter.exceeded()) throw outputBudgetError(PG_OUTPUT_BUDGET_BYTES);
      const rawRows = (res.rows ?? []) as Array<Record<string, unknown>>;
      const packed = this.packRows(rawRows, limit, started, sql);
      if (!rawRows.length && res.fields?.length) packed.columns = res.fields.map((f) => f.name);
      return packed;
    } catch (err) {
      // Past the budget the session was ended mid-answer: say so, not "Connection terminated".
      if (meter?.exceeded()) throw outputBudgetError(PG_OUTPUT_BUDGET_BYTES);
      throw this.describePgError(err);
    } finally {
      meter?.stop();
      // Never COMMIT: whatever the statement managed to do is undone.
      try {
        await client.query(this.statement("ROLLBACK"));
      } catch {
        /* The connection is discarded below whatever state it is in. */
      }
      // Destroy instead of returning arbitrary session state to ANY pool. This
      // also releases session locks and survives DISCARD failures/disconnects.
      client.release(true);
    }
  }

  /**
   * The MONITOR_*_PG_URL login must be what its name promises: a login other
   * than the writer's that holds nothing beyond SELECT (see
   * MONITOR_LOGIN_CHECK_SQL). A misconfigured one is refused, never silently
   * replaced by the writer's pool.
   */
  private async assertMonitorLogin(client: PoolClient, target: PgTarget): Promise<void> {
    const identity = await client.query<{ name: string; privileged: boolean }>(this.statement(MONITOR_LOGIN_CHECK_SQL));
    const writerIdentity = await target.writer.query<{ name: string }>("SELECT current_user AS name");
    const role = identity.rows[0];
    if (!role || role.privileged || role.name === writerIdentity[0]?.name) {
      throw new Error(
        `Monitor SQL login (${target.monitorEnv}) must be distinct from the writer and have only SELECT privileges`,
      );
    }
  }

  /**
   * A console-session statement with its client-side deadline. The operator's
   * statement goes over the extended protocol, where the server refuses a
   * second statement on its own; ours are fixed text, sent as written.
   */
  private statement(text: string, operator = false): ConsoleQueryConfig {
    const query_timeout = this.timeoutMs + CLIENT_DEADLINE_GRACE_MS;
    return operator ? { text, queryMode: "extended", query_timeout } : { text, query_timeout };
  }

  /** A Postgres failure in the console's vocabulary, with any monitor URL scrubbed out. */
  private describePgError(err: unknown): Error {
    const message = err instanceof Error ? err.message : String(err);
    const code = typeof err === "object" && err !== null && "code" in err ? String(err.code) : "";
    let out: Error;
    if (code === "55P03" || /lock timeout/i.test(message)) {
      out = new Error(`query timed out after ${LOCK_TIMEOUT_MS}ms waiting for a lock`, { cause: err });
    } else if (/statement timeout/i.test(message)) {
      out = new Error(`query timed out after ${this.timeoutMs}ms`, { cause: err });
    } else if (message === "Query read timeout") {
      out = new Error(`query timed out after ${this.timeoutMs}ms (the database stopped answering)`, { cause: err });
    } else if (code === "25006") {
      out = new Error(`writes are not allowed: ${message}`, { cause: err });
    } else {
      out = err instanceof Error ? err : new Error(message);
    }
    const scrubbed = this.options.redact?.(out.message) ?? out.message;
    // A scrubbed message drops its cause: the cause still carries the URL.
    return scrubbed === out.message ? out : new Error(scrubbed);
  }

  private packRows(
    rawRows: Array<Record<string, unknown>>,
    limit: number,
    started: number,
    sql: string,
  ): SqlQueryResult {
    const truncated = rawRows.length > limit;
    const sliced = truncated ? rawRows.slice(0, limit) : rawRows;
    const columns =
      sliced.length > 0
        ? Object.keys(sliced[0])
        : [];
    const rows = sliced.map((row) => {
      const out: Record<string, string | number | boolean | null> = {};
      for (const col of columns.length ? columns : Object.keys(row)) {
        out[col] = serializeCell(row[col]);
      }
      return out;
    });
    // If we got rows but columns empty somehow, rebuild from first row.
    const cols = columns.length
      ? columns
      : rows[0]
        ? Object.keys(rows[0])
        : [];
    return {
      columns: cols,
      rows,
      rowCount: rows.length,
      truncated,
      elapsedMs: Date.now() - started,
      sql,
    };
  }
}

export function parseSqlSourceId(raw: unknown): SqlSourceId | null {
  const s = String(raw ?? "");
  if (s === "sqlite" || s === "dex-pg" || s === "explorer-pg") return s;
  return null;
}
