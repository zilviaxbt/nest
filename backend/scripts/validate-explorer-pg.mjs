/**
 * Validate explorer Postgres schema against schema-explorer.sql expectations.
 * Run: node scripts/validate-explorer-pg.mjs
 *
 * Explorer Plan A: logs, token_transfers, native_transfers and transactions
 * may be plain tables (a store created before the cutover) or range-
 * partitioned parents; information_schema lists both as BASE TABLE, and
 * `history` reports which one each is. The transactions count is the catalog
 * estimate (reltuples, or the sum over the attached partitions), never an
 * exact COUNT(*), which would read every partition. Catalog reads only for
 * those four: no partition is opened (amendment A2).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const schemaPath = path.join(__dirname, "..", "db", "postgres", "schema-explorer.sql");
// Comments stripped: they quote statements (and name tables) that the file does not run.
const sql = fs.readFileSync(schemaPath, "utf8").replace(/--[^\n]*/g, "");

const expectedTables = [...sql.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/gi)].map((m) => m[1]);
const expectedIndexes = [...sql.matchAll(/CREATE (?:UNIQUE )?INDEX IF NOT EXISTS (\w+)/gi)].map(
  (m) => m[1],
);

const c = new pg.Client({
  connectionString: process.env.EXPLORER_DATABASE_URL ?? "postgres://nest:nest@localhost:5432/nest",
});
await c.connect();

const tables = (
  await c.query(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
     ORDER BY table_name`,
  )
).rows.map((r) => r.table_name);

const indexes = (
  await c.query(
    `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' ORDER BY indexname`,
  )
).rows.map((r) => r.indexname);

const missingTables = expectedTables.filter((t) => !tables.includes(t));
const missingIndexes = expectedIndexes.filter((i) => !indexes.includes(i));

// Spot-check critical columns used by history backfill / token balances.
const critical = [
  ["blocks", "number"],
  ["meta", "key"],
  ["token_balances", "address"],
  ["token_balances", "token"],
  ["token_balances", "balance"],
  ["transactions", "hash"],
  ["token_transfers", "tx_hash"],
  ["address_relationships", "src"],
];

const missingCols = [];
for (const [table, col] of critical) {
  const { rows } = await c.query(
    `SELECT 1 FROM information_schema.columns
     WHERE table_schema='public' AND table_name=$1 AND column_name=$2`,
    [table, col],
  );
  if (!rows.length) missingCols.push(`${table}.${col}`);
}

// Smoke: watermarks + counts readable.
const meta = (
  await c.query(
    `SELECT key, value FROM meta WHERE key IN ('explorerLastBlock','explorerBackfillFloor','explorerRelBlock')`,
  )
).rows;
// The explorer history tables: shape and estimated rows, from the catalog.
const history = Object.fromEntries(
  (
    await c.query(
      `SELECT t.name, c.relkind::text AS relkind,
              CASE WHEN c.relkind = 'p' THEN
                     (SELECT COALESCE(SUM(GREATEST(ch.reltuples, 0)), 0)::bigint
                        FROM pg_inherits i JOIN pg_class ch ON ch.oid = i.inhrelid
                       WHERE i.inhparent = c.oid AND NOT i.inhdetachpending)
                   ELSE GREATEST(c.reltuples, 0)::bigint END AS estimated_rows,
              (SELECT count(*)::int FROM pg_inherits i WHERE i.inhparent = c.oid AND NOT i.inhdetachpending) AS partitions,
              (SELECT count(*)::int FROM pg_inherits i WHERE i.inhparent = c.oid AND i.inhdetachpending) AS detach_pending
         FROM unnest(ARRAY['logs','token_transfers','native_transfers','transactions']) AS t(name)
         LEFT JOIN pg_class c ON c.oid = to_regclass('public.' || t.name)`,
    )
  ).rows.map((r) => [
    r.name,
    {
      shape: r.relkind === "p" ? "partitioned" : r.relkind === "r" ? "plain" : r.relkind === null ? "missing" : r.relkind,
      estimatedRows: Number(r.estimated_rows ?? 0),
      partitions: r.partitions,
      detachPending: r.detach_pending,
    },
  ]),
);
const counts = {
  blocks: (await c.query(`SELECT COUNT(*)::int AS c FROM blocks`)).rows[0].c,
  // Estimated (see the header): exact on neither shape.
  transactions: history.transactions?.estimatedRows ?? null,
  token_balances: (await c.query(`SELECT COUNT(*)::int AS c FROM token_balances`)).rows[0].c,
};

console.log(
  JSON.stringify(
    {
      ok: missingTables.length === 0 && missingIndexes.length === 0 && missingCols.length === 0,
      expectedTables: expectedTables.length,
      presentTables: tables.length,
      missingTables,
      missingIndexes,
      missingCols,
      meta,
      history,
      counts,
    },
    null,
    2,
  ),
);

await c.end();
process.exit(missingTables.length || missingIndexes.length || missingCols.length ? 1 : 0);
