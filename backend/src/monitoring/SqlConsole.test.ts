import { describe, expect, it } from "vitest";

import type { PgDatabase } from "../database/PgDatabase";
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
