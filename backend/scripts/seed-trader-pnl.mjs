#!/usr/bin/env node
/**
 * Seed the trader_pnl clamp accumulators from the FULL swap_archive history,
 * chronologically — the one-time history pass behind the verified Top
 * Traders board. The live ingest path (ClampPnlRollupService inside
 * SwapIndexer's transaction) keeps rows current from then on.
 *
 * DOCTRINE (fill-explorer-gap.mjs): standalone operator script, plain Node
 * ESM, no imports from src/. Where behavior must match the app, the source
 * is cited and MIRRORED:
 *   - clamp rule: src/services/ClampPnlRollupService.ts (owner ruling
 *     2026-08-23) — position floors at 0; sells realize only on
 *     covered = min(qty, position) at lifetime avg cost; qty is DERIVED as
 *     amount_usd / price_usd (human units — the live path uses the same
 *     derivation so seeded and live state share units); rows with unusable
 *     usd/price count trades but move no PnL state.
 *   - trader/side: swap_archive rows already carry the resolved trader and
 *     side (src/indexers/swaps/SwapIndexer.toArchive).
 *
 * SAFE RE-RUN: builds into a TEMP table, catch-up loops until it is within
 * CATCHUP_SLACK blocks of the archive head, then swaps it in atomically —
 * readers never see a half-seeded table. Rows written by the live path
 * during the final swap window are recomputed by the NEXT re-run; drift is
 * bounded to seconds and the archive keeps the truth.
 *
 * USAGE
 *   node scripts/seed-trader-pnl.mjs [--batch 100000] [--dry-run]
 *
 * Requires DEX_DATABASE_URL in backend/.env. Creates (IF NOT EXISTS) the
 * chain-order index idx_swap_archive_block_logi the walk depends on.
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadDotenv } from "dotenv";
import pg from "pg";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
loadDotenv({ path: path.join(__dirname, "..", ".env") });

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(name);
  return i === -1 ? fallback : (args[i + 1] ?? fallback);
};
const DRY = args.includes("--dry-run");
const BATCH = Number.parseInt(flag("--batch", "100000"), 10);
const CATCHUP_SLACK = 2_000;

const DB_URL = process.env.DEX_DATABASE_URL;
if (!DB_URL) throw new Error("DEX_DATABASE_URL not set in backend/.env");
if (!Number.isInteger(BATCH) || BATCH < 1_000) throw new Error("--batch must be >= 1000");

const client = new pg.Client({ connectionString: DB_URL });
await client.connect();

const now = () => new Date().toISOString();
const log = (msg) => console.log(`${now()} ${msg}`);

// Chain-order pagination needs this once; harmless if it already exists.
log("Ensuring chain-order index on swap_archive (one-time, may take minutes)…");
await client.query(
  `CREATE INDEX IF NOT EXISTS idx_swap_archive_block_logi ON swap_archive(block, log_index)`,
);

// The clamp accumulators, keyed trader|pair — in memory for the whole pass.
// ~row count of pair_trader_stats × small object; watch RSS on huge chains.
const acc = new Map();

function apply(row) {
  const trader = row.trader;
  const pair = row.pair;
  const key = `${trader}|${pair}`;
  let a = acc.get(key);
  if (!a) {
    a = {
      trader, pair,
      boughtQty: 0, boughtUsd: 0, soldQty: 0, soldUsd: 0,
      positionQty: 0, realizedPnl: 0, tradeCount: 0,
      firstTs: Number(row.ts), lastTs: Number(row.ts),
    };
    acc.set(key, a);
  }
  a.tradeCount += 1;
  const ts = Number(row.ts);
  a.firstTs = a.firstTs === 0 ? ts : Math.min(a.firstTs, ts);
  a.lastTs = Math.max(a.lastTs, ts);

  const usd = Number(row.amount_usd);
  const price = Number(row.price_usd);
  if (!(usd > 0) || !(price > 0)) return;
  const qty = usd / price;
  if (!(qty > 0)) return;

  if (row.side === "buy") {
    a.boughtQty += qty;
    a.boughtUsd += usd;
    a.positionQty += qty;
  } else {
    const avg = a.boughtQty > 0 ? a.boughtUsd / a.boughtQty : 0;
    a.soldQty += qty;
    a.soldUsd += usd;
    const covered = Math.min(qty, a.positionQty);
    if (avg > 0 && covered > 0) a.realizedPnl += (usd * covered) / qty - covered * avg;
    a.positionQty = Math.max(0, a.positionQty - qty);
  }
}

async function walk(fromBlock, fromIdx) {
  let lastBlock = fromBlock;
  let lastIdx = fromIdx;
  let rows = 0;
  for (;;) {
    const res = await client.query(
      `SELECT trader, pair, side, amount_usd, price_usd, ts, block, log_index
       FROM swap_archive
       WHERE (block, log_index) > ($1, $2)
       ORDER BY block, log_index
       LIMIT $3`,
      [lastBlock, lastIdx, BATCH],
    );
    if (res.rows.length === 0) break;
    for (const r of res.rows) apply(r);
    rows += res.rows.length;
    const tail = res.rows[res.rows.length - 1];
    lastBlock = Number(tail.block);
    lastIdx = Number(tail.log_index);
    if (rows % (BATCH * 5) === 0) {
      log(`…${rows.toLocaleString()} rows, at block ${lastBlock.toLocaleString()}, keys=${acc.size.toLocaleString()}`);
    }
  }
  return { lastBlock, lastIdx, rows };
}

log("Walking swap_archive chronologically…");
let cursor = await walk(-1, -1);
log(`Main pass: ${cursor.rows.toLocaleString()} rows, ${acc.size.toLocaleString()} (trader,pair) keys.`);

// Catch-up: archive keeps growing while we walk; loop until the remaining
// delta is one small batch.
for (let i = 0; i < 10; i++) {
  const head = await client.query(`SELECT MAX(block) AS b FROM swap_archive`);
  const headBlock = Number(head.rows[0]?.b ?? 0);
  if (headBlock - cursor.lastBlock <= CATCHUP_SLACK) break;
  const step = await walk(cursor.lastBlock, cursor.lastIdx);
  log(`Catch-up pass ${i + 1}: +${step.rows.toLocaleString()} rows.`);
  if (step.rows === 0) break;
  cursor = step;
}

if (DRY) {
  let totalRealized = 0;
  for (const a of acc.values()) totalRealized += a.realizedPnl;
  log(`DRY RUN: would write ${acc.size.toLocaleString()} rows; Σ realized = $${totalRealized.toFixed(2)}. Nothing written.`);
  await client.end();
  process.exit(0);
}

log("Writing into trader_pnl_seed (temp) …");
await client.query(`DROP TABLE IF EXISTS trader_pnl_seed`);
await client.query(`CREATE TABLE trader_pnl_seed (LIKE trader_pnl INCLUDING ALL)`);

const rows = [...acc.values()];
const CHUNK = 5_000;
for (let i = 0; i < rows.length; i += CHUNK) {
  const slice = rows.slice(i, i + CHUNK);
  const values = [];
  const tuples = slice.map((r, j) => {
    values.push(
      r.trader, r.pair, r.boughtQty, r.boughtUsd, r.soldQty, r.soldUsd,
      r.positionQty, r.realizedPnl, r.tradeCount, r.firstTs, r.lastTs,
    );
    const b = j * 11;
    return `($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7},$${b + 8},$${b + 9},$${b + 10},$${b + 11})`;
  });
  await client.query(
    `INSERT INTO trader_pnl_seed
       (trader, pair, bought_qty, bought_usd, sold_qty, sold_usd, position_qty, realized_pnl, trade_count, first_ts, last_ts)
     VALUES ${tuples.join(",")}`,
    values,
  );
  if ((i / CHUNK) % 20 === 0) log(`…inserted ${Math.min(i + CHUNK, rows.length).toLocaleString()}/${rows.length.toLocaleString()}`);
}

log("Atomic swap-in…");
await client.query("BEGIN");
await client.query(`DROP TABLE trader_pnl`);
await client.query(`ALTER TABLE trader_pnl_seed RENAME TO trader_pnl`);
await client.query("COMMIT");

log(`DONE: trader_pnl seeded with ${rows.length.toLocaleString()} rows through block ${cursor.lastBlock.toLocaleString()}.`);
log("Run the leaderboard refresh (TraderLeaderboardJob ticks within its interval) or restart nest-indexer to refresh immediately.");
await client.end();
