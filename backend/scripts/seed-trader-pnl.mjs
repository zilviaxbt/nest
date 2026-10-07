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
 *   - clamp rule, in scripts/lib/trader-pnl-accumulator.mjs so it is tested
 *     by import: src/services/ClampPnlRollupService.ts (owner ruling
 *     2026-08-23) — position floors at 0; sells realize only on
 *     covered = min(qty, position) at lifetime avg cost; qty is DERIVED as
 *     amount_usd / price_usd (the only derivation the archive supports, so
 *     the live path uses it too and both share units); rows with unusable
 *     usd/price count in trade_count and do NOT count in priced_trade_count.
 *     Unpriced buys add no basis. An unpriced sell (unless its known USD
 *     value is dust) moves the tracked position into retired_qty, which a
 *     later sell draws on for a loss but never a gain (amendment
 *     2026-10-07); realized history is kept, and the row is never marked
 *     stale — stale means a refused out-of-order swap, which this
 *     chain-order walk cannot produce.
 *   - trader/side: swap_archive rows already carry the resolved trader and
 *     side (src/indexers/swaps/SwapIndexer.toArchive).
 *
 * EXACTNESS. The naive build-then-swap loses every trade the live indexer
 * ingests while the seed is inserting — potentially many minutes of trades,
 * silently, forever. Instead the swap-in is fenced:
 *   1. bulk walk         — build accumulators for all history
 *   2. catch-up walks    — the archive grew while we walked
 *   3. bulk insert       — write every row into trader_pnl_seed
 *   4. converge          — re-walk + upsert only what changed, unlocked,
 *                          until a walk returns nothing
 *   5. fenced swap-in    — LOCK trader_pnl, final walk, upsert, DROP+RENAME
 * Step 5 works because SwapIndexer writes swap_archive and trader_pnl in ONE
 * transaction: holding ACCESS EXCLUSIVE on trader_pnl means no new archive
 * row can commit underneath us, so the final walk provably reaches the head.
 * The lock is held for one small walk (~seconds), not the whole insert.
 *
 * MEMORY. One accumulator per (trader, token) is held for the whole pass —
 * millions of keys on Robinhood Chain as of 2026-08, gigabytes of heap, over
 * Node's ~4GB default ceiling. Run it with room:
 *
 *   node --max-old-space-size=12288 scripts/seed-trader-pnl.mjs
 *
 * The script refuses to start below MIN_HEAP_MB rather than OOM an hour in.
 *
 * USAGE
 *   node --max-old-space-size=12288 scripts/seed-trader-pnl.mjs \
 *     [--batch 100000] [--dry-run] [--force]
 *
 * --dry-run writes nothing and measures the 2026-10-07 amendment rule against
 * rule: the same walk also runs the 2026-08-23 rule and logs how many rows
 * move, which way, and the biggest moves.
 *
 * Requires DEX_DATABASE_URL in backend/.env. Ensures the chain-order index
 * idx_swap_archive_block_logi exists, built CONCURRENTLY — a plain CREATE
 * INDEX would take a SHARE lock and stall live ingest for the whole build.
 */

import path from "node:path";
import v8 from "node:v8";
import { fileURLToPath } from "node:url";
import { config as loadDotenv } from "dotenv";
import pg from "pg";

import { apply, compareRules, createSeedState } from "./lib/trader-pnl-accumulator.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
loadDotenv({ path: path.join(__dirname, "..", ".env") });

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(name);
  return i === -1 ? fallback : (args[i + 1] ?? fallback);
};
const DRY = args.includes("--dry-run");
const FORCE = args.includes("--force");
const BATCH = Number.parseInt(flag("--batch", "100000"), 10);
/** How close to the archive head the unlocked passes must get before fencing. */
const CATCHUP_SLACK = 2_000;
/** Params per row; Postgres caps a statement at 65535 (CHUNK × COLS = 60,000). */
const COLS = 15;
const CHUNK = 4_000;
const MIN_HEAP_MB = 8_192;

const DB_URL = process.env.DEX_DATABASE_URL;
if (!DB_URL) throw new Error("DEX_DATABASE_URL not set in backend/.env");
if (!Number.isInteger(BATCH) || BATCH < 1_000) throw new Error("--batch must be >= 1000");

const heapMb = Math.round(v8.getHeapStatistics().heap_size_limit / 1048576);
if (heapMb < MIN_HEAP_MB && !FORCE) {
  console.error(
    `Heap ceiling is ${heapMb}MB; this pass holds one accumulator per (trader, token)\n` +
      `and will exhaust it partway through, wasting the whole walk. Re-run as:\n\n` +
      `  node --max-old-space-size=12288 scripts/seed-trader-pnl.mjs\n\n` +
      `(--force overrides, e.g. on a small chain.)`,
  );
  process.exit(1);
}

const client = new pg.Client({ connectionString: DB_URL });
await client.connect();

// A real run writes retired_qty, which the app's boot DDL adds. Seeding
// before the backend is deployed would fail at the bulk insert, after the
// whole multi-hour walk, so check first. A dry run writes nothing.
if (!DRY) {
  const { rows } = await client.query(
    `SELECT 1 FROM information_schema.columns
     WHERE table_name = 'trader_pnl' AND column_name = 'retired_qty'`,
  );
  if (rows.length === 0) {
    console.error(
      "trader_pnl has no retired_qty column yet. Deploy the backend first (its boot DDL\n" +
        "adds the column), then seed. --dry-run works without it.",
    );
    await client.end();
    process.exit(1);
  }
}

const now = () => new Date().toISOString();
const log = (msg) => console.log(`${now()} ${msg}`);
const rssMb = () => Math.round(process.memoryUsage().rss / 1048576);

// CONCURRENTLY: a plain build holds SHARE on swap_archive and blocks every
// INSERT until it finishes — on a large archive that stalls the live tail for
// tens of minutes and mints ingest_gaps. Cannot run inside a transaction.
// A --dry-run must not build a multi-GB index as a side effect, so it only
// reports what a real run would do.
{
  const { rows: idx } = await client.query(
    `SELECT to_regclass('public.idx_swap_archive_block_logi') IS NOT NULL AS present`,
  );
  const present = idx[0]?.present === true;
  if (present) {
    log("Chain-order index present.");
  } else if (DRY) {
    log("DRY RUN: chain-order index is MISSING; a real run would build it CONCURRENTLY.");
  } else {
    log("Building chain-order index on swap_archive (CONCURRENTLY, may take a while)…");
    await client.query(
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_swap_archive_block_logi ON swap_archive(block, log_index)`,
    );
  }
}

/**
 * pool address → its traded (non-quote) token, mirroring
 * SwapIndexer.baseIsToken0: the quote is the wrapped native, and when NEITHER
 * side is it the base is token0. swap_archive records the POOL, but PnL is
 * accounted per TOKEN (owner ruling 2026-08-23), so the walk resolves one to
 * the other. ~15k pools — trivially small next to the accumulators.
 */
const WNATIVE = (process.env.WRAPPED_NATIVE_ADDRESS ?? "").toLowerCase();
if (!WNATIVE) {
  throw new Error(
    "WRAPPED_NATIVE_ADDRESS not set in backend/.env — without it every pool " +
      "resolves to token0 and roughly 89% of positions would be keyed to WETH.",
  );
}
const poolToken = new Map();
{
  const { rows } = await client.query(`SELECT address, token0, token1 FROM pairs`);
  for (const p of rows) {
    const t0 = String(p.token0 ?? "").toLowerCase();
    const t1 = String(p.token1 ?? "").toLowerCase();
    const base = t1 === WNATIVE ? t0 : t0 === WNATIVE ? t1 : t0;
    if (base) poolToken.set(String(p.address).toLowerCase(), base);
  }
  log(`Loaded ${poolToken.size.toLocaleString()} pool→token mappings.`);
}

/**
 * The walk's state: one clamp accumulator per `trader|token`, the keys dirtied
 * since the last write (null until the bulk insert has run) and the counters.
 * apply(state, row) is the clamp rule itself; see the lib module. A dry run
 * also carries the 2026-08-23 rule's figures for compareRules.
 */
const state = createSeedState(poolToken, { compare: DRY });
const { acc } = state;

/** Walk chronologically from just after (fromBlock, fromIdx) to the head. */
async function walk(fromBlock, fromIdx, label) {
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
    for (const r of res.rows) apply(state, r);
    rows += res.rows.length;
    const tail = res.rows[res.rows.length - 1];
    lastBlock = Number(tail.block);
    lastIdx = Number(tail.log_index);
    if (rows % (BATCH * 5) === 0) {
      log(
        `…${label}: ${rows.toLocaleString()} rows, block ${lastBlock.toLocaleString()}, ` +
          `keys=${acc.size.toLocaleString()}, rss=${rssMb()}MB`,
      );
    }
  }
  return { lastBlock, lastIdx, rows };
}

/** Upsert the given keys into `table` (whole rows — the state is order-sensitive). */
async function writeKeys(table, keys) {
  const list = [...keys];
  for (let i = 0; i < list.length; i += CHUNK) {
    const slice = list.slice(i, i + CHUNK);
    const values = [];
    const tuples = slice.map((key, j) => {
      const cut = key.indexOf("|");
      const a = acc.get(key);
      values.push(
        key.slice(0, cut), key.slice(cut + 1),
        a.boughtQty, a.boughtUsd, a.soldQty, a.soldUsd, a.positionQty,
        a.realizedPnl, a.tradeCount, a.pricedTradeCount, a.lastBlock, false,
        a.firstTs, a.lastTs, a.retiredQty,
      );
      const b = j * COLS;
      return `(${Array.from({ length: COLS }, (_, k) => `$${b + k + 1}`).join(",")})`;
    });
    await client.query(
      `INSERT INTO ${table}
         (trader, token, bought_qty, bought_usd, sold_qty, sold_usd, position_qty,
          realized_pnl, trade_count, priced_trade_count, last_block, stale,
          first_ts, last_ts, retired_qty)
       VALUES ${tuples.join(",")}
       ON CONFLICT (trader, token) DO UPDATE SET
         bought_qty = EXCLUDED.bought_qty, bought_usd = EXCLUDED.bought_usd,
         sold_qty = EXCLUDED.sold_qty, sold_usd = EXCLUDED.sold_usd,
         position_qty = EXCLUDED.position_qty, realized_pnl = EXCLUDED.realized_pnl,
         trade_count = EXCLUDED.trade_count,
         priced_trade_count = EXCLUDED.priced_trade_count,
         last_block = EXCLUDED.last_block, stale = EXCLUDED.stale,
         first_ts = EXCLUDED.first_ts, last_ts = EXCLUDED.last_ts,
         retired_qty = EXCLUDED.retired_qty`,
      values,
    );
    if ((i / CHUNK) % 20 === 0) {
      log(`…wrote ${Math.min(i + CHUNK, list.length).toLocaleString()}/${list.length.toLocaleString()}`);
    }
  }
}

const archiveHead = async () => {
  const r = await client.query(`SELECT MAX(block) AS b FROM swap_archive`);
  return Number(r.rows[0]?.b ?? 0);
};

// ── 1. bulk walk ────────────────────────────────────────────────────────────
log("Walking swap_archive chronologically…");
let cursor = await walk(-1, -1, "main");
log(
  `Main pass: ${cursor.rows.toLocaleString()} rows, ` +
    `${acc.size.toLocaleString()} (trader,token) keys, rss=${rssMb()}MB.`,
);

// ── 2. unlocked catch-up ────────────────────────────────────────────────────
for (let i = 0; i < 10; i++) {
  const head = await archiveHead();
  if (head - cursor.lastBlock <= CATCHUP_SLACK) break;
  const step = await walk(cursor.lastBlock, cursor.lastIdx, `catch-up ${i + 1}`);
  log(`Catch-up pass ${i + 1}: +${step.rows.toLocaleString()} rows.`);
  if (step.rows === 0) break;
  cursor = step;
}

let totalTrades = 0;
let pricedTrades = 0;
for (const a of acc.values()) {
  totalTrades += a.tradeCount;
  pricedTrades += a.pricedTradeCount;
}
const coveragePct = totalTrades > 0 ? (100 * pricedTrades) / totalTrades : 0;
log(
  `Coverage: ${pricedTrades.toLocaleString()}/${totalTrades.toLocaleString()} trades ` +
    `(${coveragePct.toFixed(1)}%) carried a usable USD price and scored.`,
);
log(
  `Retirements: ${state.retirements.toLocaleString()} unpriced sells retired a tracked ` +
    `position (events, not rows; a dry run also compares the two rules row by row).`,
);
if (state.unmappedPools > 0) {
  log(
    `NOTE: ${state.unmappedPools.toLocaleString()} archived swaps referenced a pool ` +
      `absent from the pairs table and were skipped (no token to account them to).`,
  );
}

if (DRY) {
  // The amendment's reach is measured rule against rule over this one walk,
  // NOT against the live table: a reseed also restores stale rows and rows
  // whose live state drifted from the archive, and on the review sample those
  // outweighed the amendment and pointed the other way.
  const cmp = compareRules(state, 50);
  const usd = (v) => `$${v.toFixed(2)}`;
  log(
    `DRY RUN: would write ${acc.size.toLocaleString()} rows; ` +
      `Σ realized = ${usd(cmp.realized)}; ` +
      `open positions = ${cmp.open.toLocaleString()}. Nothing written.`,
  );
  log(
    `Amendment vs the 2026-08-23 rule over this walk: ${cmp.changed.toLocaleString()} rows change ` +
      `(realized falls on ${cmp.fell.toLocaleString()}, rises on ${cmp.rose.toLocaleString()}; ` +
      `${cmp.closed.toLocaleString()} open positions close). Σ realized ${usd(cmp.baseRealized)} → ` +
      `${usd(cmp.realized)}; open positions ${cmp.baseOpen.toLocaleString()} → ${cmp.open.toLocaleString()}.`,
  );
  if (cmp.rose > 0) {
    log(`WARNING: realized ROSE on ${cmp.rose.toLocaleString()} rows. The amendment never raises it; do not seed.`);
  }
  log("Biggest realized moves (2026-08-23 rule → amendment), trader|token:");
  for (const m of cmp.top) log(`  ${m.key}  ${usd(m.before)} → ${usd(m.after)}`);
  await client.end();
  process.exit(0);
}

// ── 3. bulk insert into the shadow table ────────────────────────────────────
log(`Writing ${acc.size.toLocaleString()} rows into trader_pnl_seed…`);
await client.query(`DROP TABLE IF EXISTS trader_pnl_seed`);
await client.query(`CREATE TABLE trader_pnl_seed (LIKE trader_pnl INCLUDING ALL)`);
await writeKeys("trader_pnl_seed", acc.keys());

// ── 4. converge, unlocked ───────────────────────────────────────────────────
// The archive grew during that insert. Re-walk and push only what changed, so
// the fenced step below has almost nothing left to do.
const dirty = new Set();
state.dirty = dirty;
for (let i = 0; i < 10; i++) {
  const step = await walk(cursor.lastBlock, cursor.lastIdx, `converge ${i + 1}`);
  if (step.rows === 0) break;
  cursor = step;
  log(`Converge pass ${i + 1}: +${step.rows.toLocaleString()} rows, ${dirty.size.toLocaleString()} rows to re-write.`);
  await writeKeys("trader_pnl_seed", dirty);
  dirty.clear();
}

// ── 5. fenced swap-in ───────────────────────────────────────────────────────
// ACCESS EXCLUSIVE on trader_pnl blocks SwapIndexer's flush transaction, which
// writes swap_archive in that SAME transaction — so once we hold it, the
// archive head cannot advance and this final walk provably reaches it.
log("Fencing trader_pnl for the final catch-up and swap-in…");
await client.query("BEGIN");
try {
  await client.query("LOCK TABLE trader_pnl IN ACCESS EXCLUSIVE MODE");
  const tail = await walk(cursor.lastBlock, cursor.lastIdx, "fenced");
  if (tail.rows > 0) {
    cursor = tail;
    log(`Fenced catch-up: +${tail.rows.toLocaleString()} rows, ${dirty.size.toLocaleString()} rows to re-write.`);
    await writeKeys("trader_pnl_seed", dirty);
  } else {
    log("Fenced catch-up: already at the head.");
  }
  await client.query(`DROP TABLE trader_pnl`);
  await client.query(`ALTER TABLE trader_pnl_seed RENAME TO trader_pnl`);
  await client.query("COMMIT");
} catch (err) {
  await client.query("ROLLBACK").catch(() => {});
  throw err;
}

// Cosmetic: keep the constraint name matching the table for anyone reading
// psql \d later. Never worth failing the seed over.
await client
  .query(`ALTER INDEX IF EXISTS trader_pnl_seed_pkey RENAME TO trader_pnl_pkey`)
  .catch(() => {});

// The swapped-in table has no planner statistics, so the per-flush getMany
// could plan as a sequential scan over millions of rows until autovacuum
// catches up. Analyze now.
log("Analyzing trader_pnl…");
await client.query(`ANALYZE trader_pnl`);

// TraderLeaderboardJob refuses to publish a board until this exists: without
// it the board would rank whoever traded since the deploy while the page
// calls it all-time. Keep the key in step with META_TRADER_PNL_SEEDED in
// src/services/TraderLeaderboardJob.ts.
await client.query(
  `INSERT INTO dex_meta (key, value) VALUES ('traderPnlSeededThroughBlock', $1)
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
  [String(cursor.lastBlock)],
);

log(
  `DONE: trader_pnl seeded with ${acc.size.toLocaleString()} rows through block ` +
    `${cursor.lastBlock.toLocaleString()} (coverage ${coveragePct.toFixed(1)}%).`,
);
log("TraderLeaderboardJob rebuilds the board on its next tick; restart nest-indexer to force it.");
await client.end();
