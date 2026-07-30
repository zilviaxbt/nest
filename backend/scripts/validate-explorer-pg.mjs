/**
 * Validate explorer Postgres schema against schema-explorer.sql expectations.
 * Run: node scripts/validate-explorer-pg.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const schemaPath = path.join(__dirname, "..", "db", "postgres", "schema-explorer.sql");
const sql = fs.readFileSync(schemaPath, "utf8");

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
const counts = {
  blocks: (await c.query(`SELECT COUNT(*)::int AS c FROM blocks`)).rows[0].c,
  transactions: (await c.query(`SELECT COUNT(*)::int AS c FROM transactions`)).rows[0].c,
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
      counts,
    },
    null,
    2,
  ),
);

await c.end();
process.exit(missingTables.length || missingIndexes.length || missingCols.length ? 1 : 0);
