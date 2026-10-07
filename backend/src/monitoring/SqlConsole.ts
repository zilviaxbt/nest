import { execFile } from "node:child_process";
import type { Pool } from "pg";
import type { Database } from "../database/Database";
import type { PgDatabase } from "../database/PgDatabase";

/**
 * Read-only SQL console for Nest Ops (Redash-lite).
 *
 * OPS-ONLY SEAM EXCEPTION: this is the sole monitoring-scoped place that runs
 * ad-hoc SQL against the raw SQLite / Postgres handles. Product API, indexers,
 * and repositories must NOT import or reuse this — keep the repo seam intact.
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
const QUERY_TIMEOUT_MS = 5000;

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

const FORBIDDEN =
  /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|ATTACH|DETACH|PRAGMA|REPLACE|VACUUM|REINDEX|GRANT|REVOKE|COPY|TRUNCATE|CALL|EXECUTE|DO)\b/i;
const SIDE_EFFECT_FUNCTION = /\b(set_config|pg_terminate_backend|pg_cancel_backend|pg_reload_conf|pg_rotate_logfile|pg_read_file|pg_read_binary_file|pg_write_file|dblink|lo_import|lo_export)\b/i;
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
  if (SELECT_INTO.test(sql)) throw new Error("SELECT INTO is not allowed");
  if (!/^(SELECT|WITH)\b/i.test(sql)) {
    throw new Error("query must start with SELECT or WITH");
  }
}

function clampLimit(raw: unknown): number {
  const n = typeof raw === "number" ? raw : Number.parseInt(String(raw ?? DEFAULT_LIMIT), 10);
  if (!Number.isFinite(n)) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, Math.max(1, Math.floor(n)));
}

/** Cap the outer result, regardless of literal or subquery LIMIT clauses. */
function ensureLimit(sql: string, limit: number): string {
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

export interface SqlConsoleOptions {
  /** Dedicated pools using a distinct, nonprivileged SELECT-only login. */
  readonly dexQueryPool?: Pool;
  readonly explorerQueryPool?: Pool;
  readonly timeoutMs?: number;
}

// Runs in a separately killable process: synchronous SQLite must never occupy
// the indexer event loop. No schema writes, mutable shared handle or extensions.
const SQLITE_QUERY_CHILD = `
const fs = require('node:fs');
const input = JSON.parse(fs.readFileSync(0, 'utf8'));
const Sqlite = require(input.module);
const db = new Sqlite(input.path, { readonly: true, fileMustExist: true });
try {
  db.pragma('query_only = ON');
  const stmt = db.prepare(input.sql);
  if (!stmt.readonly) throw new Error('only read-only statements are allowed');
  const rows = [];
  for (const row of stmt.iterate()) {
    rows.push(row);
    if (rows.length >= input.maxRows) break;
  }
  process.stdout.write(JSON.stringify(rows, (_key, value) =>
    typeof value === 'bigint' ? value.toString() : value));
} finally { db.close(); }
`;

export class SqlConsole {
  constructor(
    private readonly sqlite: Database,
    private readonly dexPg?: PgDatabase,
    private readonly explorerPg?: PgDatabase,
    private readonly options: SqlConsoleOptions = {},
  ) {}

  public async close(): Promise<void> {
    await Promise.all([...new Set([this.options.dexQueryPool, this.options.explorerQueryPool])]
      .filter((pool): pool is Pool => !!pool).map((pool) => pool.end()));
  }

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
    const started = Date.now();

    if (source === "sqlite") {
      return this.querySqlite(sql, limit, started);
    }
    const pool = source === "dex-pg" ? this.options.dexQueryPool : this.options.explorerQueryPool;
    if (!pool) throw new Error("SQL queries require a dedicated read-only monitor database login");
    return this.queryPg(this.pgFor(source), pool, sql, limit, started);
  }

  /** Helper used by the UI when clicking a table. */
  public browseSql(table: string, limit = 100): string {
    const safe = quoteIdentSqlite(table); // same identifier rules for both
    return `SELECT * FROM ${safe} LIMIT ${clampLimit(limit)}`;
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
    const path = this.sqlite.db.name;
    if (!path || path === ":memory:") throw new Error("SQL console requires a file-backed SQLite database");
    const timeoutMs = this.options.timeoutMs ?? QUERY_TIMEOUT_MS;
    const rows = await new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
      const child = execFile(process.execPath, ["--max-old-space-size=64", "-e", SQLITE_QUERY_CHILD], {
        timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024,
      }, (error, stdout) => {
        if (error) {
          reject(new Error(error.killed ? `query timed out or exceeded its result budget after ${timeoutMs}ms` : "SQLite query failed", { cause: error }));
          return;
        }
        try { resolve(JSON.parse(stdout) as Array<Record<string, unknown>>); }
        catch (error) { reject(error instanceof Error ? error : new Error(String(error))); }
      });
      child.stdin?.on("error", () => { /* execFile reports child termination. */ });
      child.stdin?.end(JSON.stringify({ path, sql, maxRows: limit + 1, module: require.resolve("better-sqlite3") }));
    });
    return this.packRows(rows, limit, started, sql);
  }

  private async queryPg(
    writer: PgDatabase,
    pool: Pool,
    sql: string,
    limit: number,
    started: number,
  ): Promise<SqlQueryResult> {
    const client = await pool.connect();
    client.on("error", () => { /* In-flight queries reject; avoid an unhandled error event. */ });
    try {
      await client.query("BEGIN READ ONLY");
      await client.query(`SET LOCAL statement_timeout = ${this.options.timeoutMs ?? QUERY_TIMEOUT_MS}`);
      await client.query("SET LOCAL lock_timeout = 1000");
      const identity = await client.query<{ name: string; privileged: boolean }>(`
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
          AS privileged FROM pg_roles r WHERE r.rolname = current_user`);
      const writerIdentity = await writer.query<{ name: string }>("SELECT current_user AS name");
      const role = identity.rows[0];
      if (!role || role.privileged || role.name === writerIdentity[0]?.name) {
        throw new Error("Monitor SQL login must be distinct from the writer and have only SELECT privileges");
      }
      const res = await client.query(sql);
      await client.query("COMMIT");
      const rawRows = (res.rows ?? []) as Array<Record<string, unknown>>;
      const packed = this.packRows(rawRows, limit, started, sql);
      if (!rawRows.length && res.fields?.length) packed.columns = res.fields.map((f) => f.name);
      return packed;
    } catch (err) {
      try { await client.query("ROLLBACK"); } catch { /* The connection is discarded below. */ }
      const msg = err instanceof Error ? err.message : String(err);
      if (/statement timeout|canceling statement/i.test(msg)) {
        throw new Error(`query timed out after ${this.options.timeoutMs ?? QUERY_TIMEOUT_MS}ms`, { cause: err });
      }
      throw err instanceof Error ? err : new Error(msg);
    } finally {
      // Destroy instead of returning arbitrary session state to ANY pool. This
      // also releases session locks and survives DISCARD failures/disconnects.
      client.release(true);
    }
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
