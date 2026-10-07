import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Database } from "../database/Database";
import type { PgDatabase } from "../database/PgDatabase";
import { NoopLogger } from "../test/kit";
import { PG_LIST_TABLES_SQL, SqlConsole } from "./SqlConsole";

/**
 * The SQL console's Postgres sidebar once Explorer Plan A partitions the
 * history tables (design §4.5): parents, not their leaves, with the leaves'
 * estimates summed, from catalog rows only (amendment A2).
 */
describe("SqlConsole.listTables on Postgres", () => {
  it("one catalog query: plain tables and partitioned parents, never partitions, no partition opened", async () => {
    const seen: string[] = [];
    const pg = {
      query: async (sql: string) => {
        seen.push(sql);
        return [
          { table_name: "blocks", row_count: "51234401" },
          { table_name: "logs", row_count: 118_689_256 },
          { table_name: "fresh_table", row_count: null },
        ];
      },
    } as unknown as PgDatabase;
    const tables = await new SqlConsole({} as never, undefined, pg).listTables("explorer-pg");
    expect(seen).toEqual([PG_LIST_TABLES_SQL]);
    expect(tables).toEqual([
      { name: "blocks", rowCount: 51_234_401 },
      { name: "logs", rowCount: 118_689_256 },
      { name: "fresh_table", rowCount: null },
    ]);
    expect(PG_LIST_TABLES_SQL).toMatch(/c\.relkind IN \('r', 'p'\) AND NOT c\.relispartition/);
    expect(PG_LIST_TABLES_SQL).toMatch(/NOT i\.inhdetachpending/);
    expect(PG_LIST_TABLES_SQL).not.toMatch(/pg_get_expr|_size\(/);
  });
});

function pgHarness(options: { privileged?: boolean; sameUser?: boolean; fail?: boolean } = {}) {
  const queries: string[] = [];
  const client = { on: vi.fn(), release: vi.fn(), query: vi.fn(async (sql: string) => {
    queries.push(sql);
    if (sql.includes("FROM pg_roles")) return { rows: [{ name: "monitor", privileged: options.privileged ?? false }] };
    if (sql.startsWith("SELECT * FROM (")) {
      if (options.fail) throw new Error("query error");
      return { rows: [{ value: 1 }, { value: 2 }], fields: [{ name: "value" }] };
    }
    return { rows: [] };
  }) };
  const pool = { connect: vi.fn(async () => client), end: vi.fn(async () => undefined) };
  const writer = { pool: { connect: vi.fn() }, query: vi.fn(async () => [{ name: options.sameUser ? "monitor" : "writer" }]) };
  const console = new SqlConsole({} as never, writer as never, undefined, { dexQueryPool: pool as never });
  return { console, client, pool, writer, queries };
}

describe("isolated Postgres SQL console", () => {
  it("uses a distinct read-only login, caps outer results and destroys session state", async () => {
    const h = pgHarness();
    const result = await h.console.query("dex-pg", "SELECT 'LIMIT 999999' AS value", 1);
    expect(h.queries[0]).toBe("BEGIN READ ONLY");
    expect(h.queries).toContain("SET LOCAL statement_timeout = 5000");
    expect(result.sql).toBe("SELECT * FROM (SELECT 'LIMIT 999999' AS value\n) AS nest_console_result LIMIT 2");
    expect(result.rows).toHaveLength(1);
    expect(result.truncated).toBe(true);
    expect(h.client.release).toHaveBeenCalledWith(true);
    expect(h.writer.pool.connect).not.toHaveBeenCalled();
  });
  it.each(["SELECT set_config('search_path','other',false)", "SELECT pg_terminate_backend(1)",
    "SELECT pg_cancel_backend(1)", "SELECT 1; SELECT 2", "WITH x AS (DELETE FROM pairs RETURNING *) SELECT * FROM x"])("rejects %s before connecting", async (sql) => {
    const h = pgHarness();
    await expect(h.console.query("dex-pg", sql)).rejects.toThrow();
    expect(h.pool.connect).not.toHaveBeenCalled();
  });
  it.each([{ privileged: true }, { sameUser: true }])("rejects writer/privileged credentials", async (options) => {
    const h = pgHarness(options);
    await expect(h.console.query("dex-pg", "SELECT 1")).rejects.toThrow(/distinct/);
    expect(h.client.release).toHaveBeenCalledWith(true);
  });
  it("rolls back and discards the connection when a query fails", async () => {
    const h = pgHarness({ fail: true });
    await expect(h.console.query("dex-pg", "SELECT 1")).rejects.toThrow("query error");
    expect(h.queries.at(-1)).toBe("ROLLBACK");
    expect(h.client.release).toHaveBeenCalledWith(true);
  });
  it("refuses ad-hoc queries without an explicitly configured isolated pool", async () => {
    await expect(new SqlConsole({} as never, {} as never).query("dex-pg", "SELECT 1")).rejects.toThrow(/dedicated/);
  });
});

let directory: string | undefined;
let db: Database | undefined;
afterEach(() => { db?.close(); db = undefined; if (directory) rmSync(directory, { recursive: true }); directory = undefined; });
function sqlite(timeoutMs = 5000) {
  directory = mkdtempSync(join(tmpdir(), "nest-console-test-"));
  db = new Database(join(directory, "local.sqlite"), new NoopLogger());
  db.db.exec("CREATE TABLE local_rows (value INTEGER); INSERT INTO local_rows VALUES (1),(2),(3)");
  return new SqlConsole(db, undefined, undefined, { timeoutMs });
}
describe("SQLite console process isolation", () => {
  it("reads local test data through a separate read-only connection with an outer cap", async () => {
    const result = await sqlite().query("sqlite", "SELECT * FROM local_rows LIMIT 999999", 2);
    expect(result.rows).toEqual([{ value: 1 }, { value: 2 }]);
    expect(result.truncated).toBe(true);
  });
  it("kills long native work while the indexer event loop remains responsive", async () => {
    let responsive = false;
    const timer = setTimeout(() => { responsive = true; }, 10);
    await expect(sqlite(200).query("sqlite", `WITH RECURSIVE n(x) AS
      (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x < 1000000000) SELECT sum(x) FROM n`))
      .rejects.toThrow(/timed out/);
    clearTimeout(timer);
    expect(responsive).toBe(true);
  });
});
