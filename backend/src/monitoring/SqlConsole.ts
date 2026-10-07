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

/** Append LIMIT when the statement is a plain SELECT/WITH without one. */
function ensureLimit(sql: string, limit: number): string {
  if (/^EXPLAIN\b/i.test(sql)) return sql;
  if (/\bLIMIT\s+\d+/i.test(sql)) return sql;
  return `${sql}\nLIMIT ${limit}`;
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

export class SqlConsole {
  constructor(
    private readonly sqlite: Database,
    private readonly dexPg?: PgDatabase,
    private readonly explorerPg?: PgDatabase,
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
    const started = Date.now();

    if (source === "sqlite") {
      return this.querySqlite(sql, limit, started);
    }
    return this.queryPg(this.pgFor(source), sql, limit, started);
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
    const db = this.sqlite.db;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        // better-sqlite3 supports interrupt(); typings omit it on some versions.
        (db as { interrupt?: () => void }).interrupt?.();
      } catch {
        /* ignore */
      }
    }, QUERY_TIMEOUT_MS);
    try {
      const stmt = db.prepare(sql);
      const rawRows = stmt.all() as Array<Record<string, unknown>>;
      if (timedOut) throw new Error(`query timed out after ${QUERY_TIMEOUT_MS}ms`);
      return this.packRows(rawRows, limit, started, sql);
    } catch (err) {
      if (timedOut) throw new Error(`query timed out after ${QUERY_TIMEOUT_MS}ms`, { cause: err });
      throw err instanceof Error ? err : new Error(String(err));
    } finally {
      clearTimeout(timer);
    }
  }

  private async queryPg(
    pg: PgDatabase,
    sql: string,
    limit: number,
    started: number,
  ): Promise<SqlQueryResult> {
    const client = await pg.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SET LOCAL statement_timeout = ${QUERY_TIMEOUT_MS}`);
      const res = await client.query(sql);
      await client.query("COMMIT");
      const rawRows = (res.rows ?? []) as Array<Record<string, unknown>>;
      // Prefer driver field names when present (handles empty result sets).
      if (rawRows.length === 0 && res.fields?.length) {
        return {
          columns: res.fields.map((f) => f.name),
          rows: [],
          rowCount: 0,
          truncated: false,
          elapsedMs: Date.now() - started,
          sql,
        };
      }
      return this.packRows(rawRows, limit, started, sql);
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch {
        /* best-effort */
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (/statement timeout|canceling statement/i.test(msg)) {
        throw new Error(`query timed out after ${QUERY_TIMEOUT_MS}ms`, { cause: err });
      }
      throw err instanceof Error ? err : new Error(msg);
    } finally {
      client.release();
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
