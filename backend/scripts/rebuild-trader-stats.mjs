#!/usr/bin/env node
/**
 * One-time rebuild of pair_trader_stats from swap_archive.
 *
 * WHY THIS SCRIPT EXISTS
 * pair_trader_stats is an ADDITIVE rollup (every write is "+= delta", see the
 * ON CONFLICT clause in PgDexRepositories.ts:1336-1343). A since-fixed restart
 * bug re-applied recent swaps' deltas on every boot, so the table's VALUES have
 * been inflating for weeks. Its KEYS are fine; the numbers are not. The
 * authoritative per-swap record is swap_archive (~25M rows, PK-deduped,
 * side-verified), so the correct rollup is a single GROUP BY over it. This
 * script deletes the rollup and recomputes it from the archive in one
 * transaction.
 *
 * WHICH STORE
 * pair_trader_stats and swap_archive both live in the DEX Postgres store:
 *   - both tables are defined in db/postgres/schema-dex.sql (142-153, 158-170)
 *   - Application.ts:171-188 builds that store from DEX_DATABASE_URL
 *     (config.dexDatabaseUrl, env.ts:244) with schemaFile: "schema-dex.sql"
 *     and wires it into createPgDexRepositories — the repository holding the
 *     pair_trader_stats upsert (PgDexRepositories.ts:1310-1345).
 * So this script reads DEX_DATABASE_URL, nothing else.
 *
 * DOCTRINE (backend/scripts style, same as fill-explorer-gap.mjs)
 * Standalone plain-Node ESM operator script: no imports from src/. Where
 * behavior must match production code, the src file/line is cited and the
 * semantics are MIRRORED, not imported:
 *   - per-swap delta semantics ..... TraderRollupService.ts:41-67
 *   - additive merge / upsert ...... PgDexRepositories.ts:1281-1307, 1336-1343
 *   - buy/sell side attribution .... SwapArchiveBackfiller.ts:331-351 (toArchived)
 *   - table schemas ................ db/postgres/schema-dex.sql:142-170
 * (The HostDudes production HOLD gates RPC traffic only; this script sends no
 *  RPC traffic — Postgres only — so no HOLD check here.)
 *
 * RACE HANDLING / ACCEPTED FUZZ
 * The live indexer keeps rolling swaps into pair_trader_stats while this runs.
 * Cutoff T = now - cutoffSeconds (default 60). In ONE transaction:
 *
 *     DELETE FROM pair_trader_stats;
 *     INSERT ... SELECT ... FROM swap_archive WHERE ts <= T GROUP BY ...;
 *
 * Accepted fuzz, deliberately NOT closed: swaps with ts in (T, now] that the
 * live path had already rolled up get their rollups DELETED here and are NOT
 * recomputed (they fail the ts <= T filter). That is a bounded, one-time
 * undercount of the final cutoffSeconds of activity — noise next to the weeks
 * of additive inflation being repaired. Live rollups committed after our
 * commit land additively on the clean base, so from commit onward the table
 * tracks correctly again; the missing (T, now] slice is never recovered and
 * never grows. The cutoff also shields the symmetric double-count edge (a
 * ts <= T archive row whose live rollup delta commits AFTER our commit) as
 * long as the live pipeline's archive->rollup lag is under cutoffSeconds;
 * raise --cutoff-seconds if the indexer is visibly lagging. Expect live
 * trader-rollup writers to block on our row locks for the duration of the
 * transaction (minutes on 25M rows) and resume at commit.
 *
 * SAFETY
 * --write refuses to run unless it can FIRST create a same-run backup table
 * pair_trader_stats_backup_YYYYMMDD (CREATE TABLE AS SELECT). If that table
 * already exists (e.g. an earlier run today), the script refuses rather than
 * silently reusing or clobbering a backup of unknown provenance.
 *
 * USAGE
 *   node scripts/rebuild-trader-stats.mjs [--cutoff-seconds 60] [--write]
 *
 * Default is DRY-RUN: prints the source-row count and the planned rollup row
 * count via the aggregation's SELECT COUNT, writes nothing.
 * Suggested first run (from backend/):
 *   node scripts/rebuild-trader-stats.mjs
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadDotenv } from "dotenv";
import pg from "pg";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Env comes from backend/.env exactly like the app (src/config/env.ts loads
// dotenv). dotenv does not override variables already exported in the shell.
loadDotenv({ path: path.join(__dirname, "..", ".env") });

// ------------------------------- CLI parsing --------------------------------

const KNOWN_FLAGS = new Set(["--cutoff-seconds", "--write"]);
const args = process.argv.slice(2);
let write = false;
let cutoffSeconds = 60;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (!KNOWN_FLAGS.has(a)) {
    console.error(`Unknown argument: ${a}`);
    console.error("Usage: node scripts/rebuild-trader-stats.mjs [--cutoff-seconds 60] [--write]");
    process.exit(1);
  }
  if (a === "--write") write = true;
  if (a === "--cutoff-seconds") {
    cutoffSeconds = Number(args[++i]);
    if (!Number.isInteger(cutoffSeconds) || cutoffSeconds < 0) {
      console.error("--cutoff-seconds must be a non-negative integer");
      process.exit(1);
    }
  }
}

const databaseUrl = process.env.DEX_DATABASE_URL?.trim();
if (!databaseUrl) {
  console.error(
    "DEX_DATABASE_URL is not set. pair_trader_stats lives in the DEX Postgres " +
      "store (Application.ts:171-188 / env.ts:244); set it in backend/.env.",
  );
  process.exit(1);
}

// ------------------------------ aggregation SQL -----------------------------

/**
 * Mirror of TraderRollupService.ts:55-56:
 *   const usd    = Number.isFinite(swap.amountUsd ?? NaN)    ? swap.amountUsd    : 0;
 *   const native = Number.isFinite(swap.amountNative ?? NaN) ? swap.amountNative : 0;
 * NULL and non-finite float8 (Postgres treats NaN as equal to NaN, so the
 * comparisons below are well-defined) both collapse to 0, exactly like
 * Number.isFinite's NaN/±Infinity rejection. Phase B archive rows carry NULL
 * amounts (SwapArchiveBackfiller.ts:278-279), so this branch is load-bearing.
 */
const finiteOrZero = (col) =>
  `(CASE WHEN ${col} IS NULL
         OR ${col} = 'NaN'::float8
         OR ${col} = 'Infinity'::float8
         OR ${col} = '-Infinity'::float8
    THEN 0 ELSE ${col} END)`;

const USD = finiteOrZero("amount_usd");
const NATIVE = finiteOrZero("amount_native");

/**
 * The rebuild aggregation. Column-by-column mirror of the live path:
 *
 *   - WHERE trader regex ......... TraderRollupService.ts:42-43 (trader =
 *       (recipient || sender).toLowerCase(), skipped unless it matches
 *       /^0x[a-f0-9]{40}$/). swap_archive.trader is that same value, already
 *       lowercased at write time (SwapArchiveBackfiller.ts:332 and
 *       PgDexRepositories.ts:1409); LOWER() is belt-and-braces.
 *   - side = 'buy' <=> isBuy ..... SwapArchiveBackfiller.ts:336-338 stores
 *       side from the IDENTICAL predicate the rollup uses (baseOut > 0 with
 *       the same baseIsToken0 orientation, TraderRollupService.ts:52-54), so
 *       CASE WHEN side = 'buy' reproduces the isBuy branch exactly, ELSE the
 *       sell branch.
 *   - buy/sell_volume_usd ........ TraderRollupService.ts:61-62
 *       (isBuy ? usd : 0 / isBuy ? 0 : usd), summed by the additive upsert
 *       PgDexRepositories.ts:1337-1338 => SUM(CASE ...).
 *   - buy/sell_count ............. TraderRollupService.ts:63-64 (1/0), summed
 *       by PgDexRepositories.ts:1339-1340 => SUM(CASE ...)::bigint.
 *   - net_native ................. TraderRollupService.ts:65
 *       (isBuy ? native : -native), summed by PgDexRepositories.ts:1341.
 *   - first_ts / last_ts ......... PgDexRepositories.ts:1292-1293 & 1342-1343
 *       (LEAST/min, GREATEST/max of swap ts) => MIN(ts) / MAX(ts).
 *   - GROUP BY pair, trader ...... the (pair, trader) merge key of
 *       PgDexRepositories.ts:1281-1307 and the table PK
 *       (schema-dex.sql:152); pair lowercased like TraderRollupService.ts:59
 *       (archive already stores it lowercase, SwapArchiveBackfiller.ts:342).
 *
 * The live rollup also skips swaps whose pair is unknown to the pairs repo
 * (TraderRollupService.ts:50); archive rows passed that same gate at write
 * time (toArchived returns null when !pair, SwapArchiveBackfiller.ts:333), so
 * no join against pairs is needed — or wanted, since pairs may have changed.
 *
 * ts is epoch SECONDS (chain block timestamps, e.g. HttpChainClient
 * getBlockTimestamp), matching the cutoff computed below.
 */
const AGG_FROM_WHERE = `
  FROM swap_archive
  WHERE ts <= $1
    AND LOWER(trader) ~ '^0x[a-f0-9]{40}$'`;

const AGG_SELECT = `
  SELECT
    LOWER(pair)                                                    AS pair,
    LOWER(trader)                                                  AS trader,
    SUM(CASE WHEN side = 'buy' THEN ${USD} ELSE 0 END)             AS buy_volume_usd,
    SUM(CASE WHEN side = 'buy' THEN 0 ELSE ${USD} END)             AS sell_volume_usd,
    SUM(CASE WHEN side = 'buy' THEN 1 ELSE 0 END)::bigint          AS buy_count,
    SUM(CASE WHEN side = 'buy' THEN 0 ELSE 1 END)::bigint          AS sell_count,
    SUM(CASE WHEN side = 'buy' THEN ${NATIVE} ELSE -${NATIVE} END) AS net_native,
    MIN(ts)                                                        AS first_ts,
    MAX(ts)                                                        AS last_ts
  ${AGG_FROM_WHERE}
  GROUP BY LOWER(pair), LOWER(trader)`;

// Explicit column list matching schema-dex.sql:142-153.
const INSERT_SQL = `
  INSERT INTO pair_trader_stats
    (pair, trader, buy_volume_usd, sell_volume_usd,
     buy_count, sell_count, net_native, first_ts, last_ts)
  ${AGG_SELECT}`;

// ---------------------------------- helpers ---------------------------------

const t0 = Date.now();
function log(msg) {
  const s = ((Date.now() - t0) / 1000).toFixed(1).padStart(7);
  console.log(`[${s}s] ${msg}`);
}
const n = (v) => Number(v); // pg returns COUNT/bigint as strings

// ----------------------------------- main -----------------------------------

async function main() {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  // Expect minutes on ~25M rows: no statement timeout for this session (the
  // server or pool default would otherwise kill the aggregation mid-flight),
  // and don't let the long rebuild transaction be reaped between statements.
  await client.query("SET statement_timeout = 0");
  await client.query("SET idle_in_transaction_session_timeout = 0");

  const cutoff = Math.floor(Date.now() / 1000) - cutoffSeconds;
  log(`mode: ${write ? "WRITE" : "DRY-RUN"} · cutoff T = ${cutoff} (now - ${cutoffSeconds}s)`);

  try {
    if (!write) {
      await dryRun(client, cutoff);
    } else {
      await rebuild(client, cutoff);
    }
  } finally {
    await client.end();
  }
}

async function dryRun(client, cutoff) {
  log("dry run: counting (no writes). Full scans of 25M rows — expect minutes.");

  const cur = await client.query("SELECT COUNT(*) AS c FROM pair_trader_stats");
  log(`pair_trader_stats current rows (inflated): ${n(cur.rows[0].c).toLocaleString()}`);

  const src = await client.query(`SELECT COUNT(*) AS c ${AGG_FROM_WHERE}`, [cutoff]);
  log(`swap_archive source rows (ts <= T, valid trader): ${n(src.rows[0].c).toLocaleString()}`);

  // Planned row count via the aggregation SELECT itself.
  const planned = await client.query(
    `SELECT COUNT(*) AS c FROM (${AGG_SELECT}) planned`,
    [cutoff],
  );
  log(`planned pair_trader_stats rows (distinct pair×trader): ${n(planned.rows[0].c).toLocaleString()}`);
  log("dry run complete — nothing was written. Re-run with --write to rebuild.");
}

async function rebuild(client, cutoff) {
  // ---- safety gate: same-run backup, or refuse -----------------------------
  const ymd = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const backup = `pair_trader_stats_backup_${ymd}`;

  const exists = await client.query("SELECT to_regclass($1) AS r", [backup]);
  if (exists.rows[0].r !== null) {
    console.error(`REFUSING --write: backup table ${backup} already exists.`);
    console.error("A same-run backup is mandatory, and reusing a backup of unknown");
    console.error("provenance is not safe. If that table is from an aborted earlier run");
    console.error("(an aborted rebuild rolled back, so pair_trader_stats is untouched),");
    console.error(`inspect it, then: DROP TABLE ${backup}; and re-run. Otherwise rename it.`);
    process.exit(1);
  }

  // Backup outside the rebuild transaction so it is durable even if the
  // rebuild dies mid-flight (in which case pair_trader_stats is untouched —
  // the transaction below rolls back atomically).
  log(`creating backup ${backup} (CREATE TABLE AS SELECT)...`);
  await client.query(`CREATE TABLE ${backup} AS SELECT * FROM pair_trader_stats`);
  const bc = await client.query(`SELECT COUNT(*) AS c FROM ${backup}`);
  log(`backup created: ${backup} · ${n(bc.rows[0].c).toLocaleString()} rows`);
  console.log(`  restore hint (full rollback of this rebuild):`);
  console.log(`    BEGIN;`);
  console.log(`    DELETE FROM pair_trader_stats;`);
  console.log(`    INSERT INTO pair_trader_stats SELECT * FROM ${backup};`);
  console.log(`    COMMIT;`);

  // ---- the rebuild: one transaction ---------------------------------------
  // DELETE (not TRUNCATE) so concurrent leaderboard readers keep working off
  // the old snapshot until commit, and so this stays an ordinary MVCC txn.
  // Live rollup upserts on deleted rows block until our commit, then apply
  // additively to the clean base. See ACCEPTED FUZZ in the header for the
  // (T, now] undercount this cutoff deliberately accepts.
  log("rebuild transaction: DELETE + INSERT..SELECT (minutes on 25M rows)...");
  try {
    await client.query("BEGIN");
    const del = await client.query("DELETE FROM pair_trader_stats");
    log(`  deleted ${del.rowCount.toLocaleString()} inflated rows`);
    const ins = await client.query(INSERT_SQL, [cutoff]);
    log(`  inserted ${ins.rowCount.toLocaleString()} recomputed rows`);
    await client.query("COMMIT");
    log("COMMIT — live rollups now accumulate additively on the rebuilt base.");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  }

  // Fresh stats for the planner after a full-table replacement.
  await client.query("ANALYZE pair_trader_stats");

  // ---- verify: eyeball before vs after ------------------------------------
  const total = await client.query("SELECT COUNT(*) AS c FROM pair_trader_stats");
  log(`verify: pair_trader_stats now holds ${n(total.rows[0].c).toLocaleString()} rows (backup held ${n(bc.rows[0].c).toLocaleString()})`);

  // Top 5 pairs by total volume in the BACKUP (before), compared to their
  // rebuilt values. Expect volumes/counts to DROP (inflation removed);
  // first_ts/last_ts and trader counts should look stable.
  const before = await client.query(`
    SELECT pair,
           SUM(buy_volume_usd + sell_volume_usd) AS vol_usd,
           SUM(buy_count + sell_count)           AS txns,
           COUNT(*)                              AS traders
    FROM ${backup}
    GROUP BY pair
    ORDER BY vol_usd DESC
    LIMIT 5`);
  const pairsTop = before.rows.map((r) => r.pair);
  const after = await client.query(
    `SELECT pair,
            SUM(buy_volume_usd + sell_volume_usd) AS vol_usd,
            SUM(buy_count + sell_count)           AS txns,
            COUNT(*)                              AS traders
     FROM pair_trader_stats
     WHERE pair = ANY($1)
     GROUP BY pair`,
    [pairsTop],
  );
  const afterByPair = new Map(after.rows.map((r) => [r.pair, r]));
  console.log("\nTop 5 pairs by volume in the backup — before vs after:");
  console.table(
    before.rows.map((b) => {
      const a = afterByPair.get(b.pair);
      return {
        pair: b.pair,
        vol_usd_before: n(b.vol_usd),
        vol_usd_after: a ? n(a.vol_usd) : 0,
        txns_before: n(b.txns),
        txns_after: a ? n(a.txns) : 0,
        traders_before: n(b.traders),
        traders_after: a ? n(a.traders) : 0,
      };
    }),
  );
  console.log(`Backup ${backup} left in place — drop it once the rebuild is validated.`);
}

main().catch((err) => {
  console.error("FAILED:", err instanceof Error ? (err.stack ?? err.message) : String(err));
  process.exit(1);
});
