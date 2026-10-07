#!/usr/bin/env node
/**
 * Re-value the USDG-priced rows of nft_sales at the native/USD rate in force
 * at each sale's block: the rule NftSaleNormalizer applies to new rows since
 * fix/nft-usdg-valuation. Before that fix the normalizer valued every ERC-20
 * other than WETH through PriceService.tokenPriceNative, the token route walk,
 * and stored USDG sales at absurd prices. In the day to 2026-10-07 17:17Z,
 * 2,820 USDG-priced Seaport rows summed to 988,198,711 native (median 415.79
 * per sale); the sample 0x0045…dec9 stored 17 USDG as 6,463,786.30 native,
 * where its block's rate (2,552.09) makes it 0.00666. BUILT, NOT RUN with
 * --write: running it is an operator decision.
 *
 * DOCTRINE (backfill-nft-sales.mjs): standalone operator script, plain Node
 * ESM, no imports from src/. Where behavior must match the app, the src file
 * is cited and the semantics are MIRRORED, not imported:
 *   - valuation: stableToNative, src/nft/NftSaleNormalizer.ts. Dollars over
 *     the rate, price_raw / 10^6 / rate, in the same operand order, so a
 *     repaired row and a row the fixed normalizer writes agree to the bit.
 *     USDG's 6 decimals are pinned here (the box's tokens row agrees).
 *   - rate at a moment: HistoricalNativeUsd.ratesAt,
 *     src/pricing/HistoricalNativeUsd.ts. The median of the latest 5 trades of
 *     the reference pool at or before the sale and no older than 900 s, each
 *     worth at least 0.01 WETH and priced above 0; the rate is 1 / median,
 *     null with no such trade or outside the 50..50,000 plausibility band.
 *     Read from `swaps`, where the reference pool's price is WETH per USDG.
 *   - reference pool: the pool PriceService.nativeUsdReferencePool elects. The
 *     default is the v4 native ETH/USDG pool KNOWN_NATIVE_USD_V4_POOLS lists
 *     (PoolId 0xbac3…bde551, stored as pair 0xbac3aa3b…e954e592), the
 *     reference on 2026-10-07. Pass --reference-pool when the live reference
 *     is another pool. It must pair WETH with USDG in `pairs`, or the run
 *     refuses.
 *   - DEX live-lag gate: src/indexer/dexLivePriority.ts. Lag is head minus
 *     dex_meta lastProcessedBlock; sticky, holding above 500 and resuming at
 *     350 or less.
 *   - explorer lag gate: src/indexer/explorerLagGate.ts. Lag is head minus
 *     meta explorerLastBlock; sticky, holding above 2,000 and resuming at 500
 *     or less. The rows this script rewrites live on the explorer's disk.
 *   Both gates are consulted before every batch. Unlike the app's gates they
 *   fail CLOSED: a missing watermark or an unreachable node holds the run, and
 *   five failed probes in a row end it.
 *   - dump window: the run refuses to start, and stops before its next batch,
 *     inside 00:30-05:45 UTC (the nightly backup).
 *
 * WHAT A ROW BECOMES (decideRow, over what rateEvidence reads from the store):
 *   - a rate is known at its ts: price_raw / 10^6 / rate ("rated", or
 *     "unchanged" when the row already holds that value). When the sample may
 *     have been cut short by the swaps pruner (see THE STORE FLOOR), its rate
 *     prices only an unpriced row or a value outside 50..50,000, and any other
 *     value is kept ("kept"): the row may have been rated from the whole sample;
 *   - no rate and a stored NULL: NULL ("unchanged");
 *   - no rate and a plausible stored value: kept ("kept"). When stored trades
 *     bracket the sale, the value's implied rate (dollars / price_native) must
 *     lie within 10% of the ANCHORS: the rates of the reference pool's nearest
 *     stored trades within 14 days before and within 14 days after the sale
 *     (the same five-trade median, without the 900 s cap), and inside
 *     50..50,000. Anchors only judge a stored value, and never price a row: a
 *     rate from another moment is not that sale's rate. One side alone does
 *     not bracket the sale, and neither do trades before it that the pruner
 *     may have cut short: the market can move more than 10% in 14 days (ETH
 *     went from 2,399 to 2,751 in the six days to 2026-09-22), and once the
 *     trades before a sale are pruned, the first stored trade after it is where
 *     the pruner stopped. Without a bracket the implied rate must lie inside
 *     50..50,000;
 *   - no rate and anything else: NULL ("nulled"). Unpriced, never absurd.
 *   Measured 2026-10-07: the reference pool has no stored trades from
 *   2026-08-25 to 09-05. Of the route walk's values in that gap, ~198k imply
 *   2,300-2,600 USD per ETH, inside the anchors (2,507 before, 2,454 after);
 *   6,617 imply under 1,500 (inflated up to 50x), and 19,772 cluster at 3,054
 *   (a consistent wrong route, 22% off).
 *
 * THE STORE FLOOR is the earliest swap still stored, of any pair, read after
 * each batch's rates (so a prune in between only makes the run trust less).
 * The swaps pruner deletes every swap older than SWAP_RETENTION_HOURS, so a
 * list of trades whose window reaches below the floor may have lost some. It
 * is whole only when it holds its five trades nearest the sale, which the
 * pruner reaches last, or when its window starts at or after the floor.
 *
 * IDEMPOTENT: a second run finds every row at its target and writes nothing,
 * also after the swaps pruner has deleted some or all of the trades an earlier
 * run read. Pruning only takes evidence away: a whole sample stays the same
 * sample, a cut-short one judges by the band, a broken bracket leaves the row
 * to the band, and every value a run writes or keeps lies inside the band.
 * Each UPDATE is a compare-and-set on the value read, so a row that changed
 * between the read and the write is skipped and counted, never overwritten.
 * Two states break the floor's meaning, so do not run during them: the pruner
 * draining a backlog after SWAP_RETENTION_HOURS is lowered (it deletes in
 * arbitrary order, leaving holes above the floor), and GapReplayer replaying a
 * range older than the retention (it lowers the floor until the pruner's next
 * pass, at most 15 minutes later). A replay inside the retention adds trades,
 * and a run after it re-values the rows they reach, as it should.
 *
 * NOT TOUCHED: other currencies (native, WETH, other ERC-20s),
 * nft_collection_stats, alerts. NftStatsJob does not see UPDATEs, because its
 * change detection keys on new block numbers. A collection's figures converge
 * on its next trade (all four windows), on a window-edge crossing (that
 * window), or on the cold rotation (the whole catalog about every 38 h). To
 * refresh every collection at once, the owner can delete the explorer meta
 * keys nftStatsLastSeenBlock and nftStatsLastEdgeTs and restart the explorer
 * role: the job then queues every collection that traded in the last 30 days
 * on its lag-gated slow queue.
 *
 * SEQUENCING: deploy the normalizer fix first. Rows written before it are the
 * ones to repair. Rows written after it hold their target, except sales the
 * normalizer valued inside a DEX ingest gap or while the DEX tail had stopped
 * (NftSaleNormalizer.stableRateHorizon): run again once GapReplayer has stored
 * such a range. The rates come from stored swaps, and the swaps pruner is NOT
 * paused on the box: the indexer's log on 2026-10-07 shows it pruning every 15
 * minutes at SWAP_RETENTION_HOURS=1080 (45 days). That day the store floor was
 * 2026-08-23 21:22Z, and it moves forward a day each day. A row older than the
 * floor can no longer be rated, and only the band judges it. The five
 * reference trades before the 08-25..09-05 gap (08-25 02:03Z to 02:18Z) start
 * leaving the store at the pruner's 2026-10-09 02:08Z pass, inside the dump
 * window. From then on only the band judges the gap's rows, so only a run that
 * finishes before 2026-10-09 00:30Z nulls the gap's inflated values that sit
 * inside 50..50,000; a later run keeps them.
 *
 * USAGE
 *   node scripts/repair-nft-usdg-prices.mjs [--from-block N] [--to-block N]
 *     [--batch-blocks 20000] [--pause-ms 250] [--reference-pool 0x...]
 *     [--statement-timeout-ms 60000] [--write [--journal <file>]]
 *
 * The default is a DRY-RUN: the same reads in read-only sessions, nothing
 * written. --write applies each batch's changes in transactions of at most
 * 1,000 rows, and first appends every changed row's key with its old and new
 * value to an UNDO JOURNAL, a new CSV file (default
 * nft-usdg-repair-<time>.csv in the working directory; an existing file is
 * refused). Restoring the old values is an UPDATE from that file. The block
 * range defaults to the whole table. Reads EXPLORER_DATABASE_URL (nft_sales,
 * meta), DEX_DATABASE_URL (swaps, pairs, dex_meta), RPC_URL (the chain head,
 * for the gates) and WRAPPED_NATIVE_ADDRESS from backend/.env. Connection
 * strings are never printed, and of RPC_URL only the host.
 *
 * EXIT: 0 done; 1 usage or configuration; 2 refused (dump window at start, or
 * the reference pool check); 3 stopped at the dump window mid-run (rerun with
 * the printed --from-block); 4 aborted (gates unmeasurable, database error).
 */

import { fsyncSync, openSync, realpathSync, writeSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// --------------------------------- constants --------------------------------

/** Global Dollar (Paxos): KNOWN_STABLECOIN_ADDRESSES, src/pricing/PriceService.ts. */
export const USDG = "0x5fc5360d0400a0fd4f2af552add042d716f1d168";
export const USDG_DECIMALS = 6;
/** First 20 bytes of the KNOWN_NATIVE_USD_V4_POOLS PoolId: the v4 pool's `pairs.address`. */
export const DEFAULT_REFERENCE_POOL = "0xbac3aa3b91584a53a579b3c999a56756e954e592";
/** HistoricalNativeUsd: HISTORICAL_RATE_MAX_AGE_SEC, _MIN_NATIVE, _SAMPLE, and the band. */
export const RATE_MAX_AGE_SEC = 900;
export const RATE_MIN_NATIVE = 0.01;
export const RATE_SAMPLE = 5;
export const MIN_ETH_USD = 50;
export const MAX_ETH_USD = 50_000;
/** dexLivePriority: DEX_LIVE_LAG_YIELD_BLOCKS / DEX_LIVE_LAG_RESUME_BLOCKS / META_DEX_LAST_BLOCK. */
export const DEX_LAG_YIELD_BLOCKS = 500;
export const DEX_LAG_RESUME_BLOCKS = 350;
export const META_DEX_LAST_BLOCK = "lastProcessedBlock";
/** explorerLagGate: EXPLORER_LAG_YIELD_BLOCKS / _RESUME_BLOCKS; CoreIndexer META_EXPLORER_LAST_BLOCK. */
export const EXPLORER_LAG_YIELD_BLOCKS = 2_000;
export const EXPLORER_LAG_RESUME_BLOCKS = 500;
export const META_EXPLORER_LAST_BLOCK = "explorerLastBlock";
/** The nightly dump window, in minutes of the UTC day: 00:30 through 05:45. */
export const DUMP_WINDOW_FIRST_MINUTE = 30;
export const DUMP_WINDOW_LAST_MINUTE = 5 * 60 + 45;
/** NftStatsJob's longest window: changed rows inside it move a rolled-up figure. */
export const STATS_WINDOW_SEC = 2_592_000;
/** How far from a rateless sale an anchor trade may sit, either side. */
export const ANCHOR_WINDOW_SEC = 14 * 86_400;
/** A kept value's implied rate may sit this far (relative) outside the anchors. */
export const ANCHOR_TOLERANCE = 0.1;
/** Rows per UPDATE (one transaction each). */
export const MAX_ROWS_PER_UPDATE = 1_000;
/** A gate probe this fresh is reused rather than repeated (explorerLagGate's probe TTL idea). */
export const GATE_PROBE_TTL_MS = 10_000;
/** Consecutive failed gate probes that end the run. */
export const GATE_MAX_FAILURES = 5;
/** Two values this close (relative) are the same value: float noise, not a change. */
const SAME_VALUE_TOLERANCE = 1e-9;

export const DEFAULTS = Object.freeze({
  batchBlocks: 20_000,
  pauseMs: 250,
  statementTimeoutMs: 60_000,
  gateSleepMs: 5_000,
  referencePool: DEFAULT_REFERENCE_POOL,
});

// ------------------------------ pure functions ------------------------------

/** Mirror of stableToNative, src/nft/NftSaleNormalizer.ts (same operand order). */
export function stableToNative(priceRaw, decimals, nativeUsd) {
  if (!Number.isFinite(nativeUsd) || nativeUsd <= 0) return null;
  const v = Number(priceRaw) / 10 ** decimals / nativeUsd;
  return Number.isFinite(v) && v >= 0 ? v : null;
}

/** Mirror of median, src/pricing/HistoricalNativeUsd.ts. */
export function median(values) {
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/**
 * The rate from one moment's sample (the reference pool's latest qualifying
 * prices, WETH per USDG): 1 / median, or null when empty or implausible.
 * Mirrors the tail of HistoricalNativeUsd.ratesAt.
 */
export function rateFromPrices(prices) {
  if (!Array.isArray(prices) || prices.length === 0) return null;
  const rate = 1 / median(prices);
  return Number.isFinite(rate) && rate >= MIN_ETH_USD && rate <= MAX_ETH_USD ? rate : null;
}

/** True inside the nightly dump window, 00:30:00 through 05:45:59 UTC. */
export function inDumpWindow(date) {
  const minute = date.getUTCHours() * 60 + date.getUTCMinutes();
  return minute >= DUMP_WINDOW_FIRST_MINUTE && minute <= DUMP_WINDOW_LAST_MINUTE;
}

/** Equal up to float noise. */
export function sameValue(a, b) {
  if (a === b) return true;
  return Math.abs(a - b) <= SAME_VALUE_TOLERANCE * Math.max(Math.abs(a), Math.abs(b));
}

/**
 * Would this stored value be what the market around the sale makes of the
 * row's dollars? `anchors` are rates (USD per native) of the reference pool's
 * nearest stored trades; the implied rate must sit within ANCHOR_TOLERANCE of
 * their span, and always inside the plausibility band, so that every value
 * kept here passes a later run that has only the band. With no anchor, the
 * band alone judges. A zero-dollar sale is plausible only at zero.
 */
export function plausibleStored(priceRaw, stored, anchors = []) {
  if (typeof stored !== "number" || !Number.isFinite(stored) || stored < 0) return false;
  const usd = Number(priceRaw) / 10 ** USDG_DECIMALS;
  if (!Number.isFinite(usd) || usd < 0) return false;
  if (usd === 0 || stored === 0) return usd === 0 && stored === 0;
  const implied = usd / stored;
  if (anchors.length === 0) return implied >= MIN_ETH_USD && implied <= MAX_ETH_USD;
  const lo = Math.max(MIN_ETH_USD, Math.min(...anchors) * (1 - ANCHOR_TOLERANCE));
  const hi = Math.min(MAX_ETH_USD, Math.max(...anchors) * (1 + ANCHOR_TOLERANCE));
  return implied >= lo && implied <= hi;
}

/**
 * What the store holds about one sale moment `t`: its SQL_RATES row, read
 * against the store floor (the earliest swap still stored, of any pair; null
 * when the table is empty). A list of trades is whole when it holds
 * RATE_SAMPLE trades, the latest ones, which the pruner reaches last, or when
 * its window starts at or after the floor.
 *  - rate: the sample's rate, as HistoricalNativeUsd takes it;
 *  - partial: the sample is not whole, so the pruner may have deleted part of
 *    the sample an earlier run rated the row from;
 *  - anchors: for a rateless moment, the rates before and after it, but only
 *    when trades on both sides bracket it and the ones before are whole. A
 *    trade before the sale is stored, so the sale is at or after the floor
 *    and the trades after it are whole too.
 * @returns {{ rate: number | null, partial: boolean, anchors: number[] }}
 */
export function rateEvidence(t, rateRow, floor) {
  const whole = (list, windowStart) => list.length >= RATE_SAMPLE || (floor !== null && windowStart >= floor);
  const prices = toNumberArray(rateRow?.prices);
  const before = toNumberArray(rateRow?.before_prices);
  const after = toNumberArray(rateRow?.after_prices);
  let anchors = [];
  if (before.length > 0 && after.length > 0 && whole(before, t - ANCHOR_WINDOW_SEC)) {
    const b = rateFromPrices(before);
    const a = rateFromPrices(after);
    if (b !== null && a !== null) anchors = [b, a];
  }
  return { rate: rateFromPrices(prices), partial: !whole(prices, t - RATE_MAX_AGE_SEC), anchors };
}

/**
 * What one USDG row becomes, given the evidence at its ts (rateEvidence): the
 * rate (null = no rate), whether its sample may have been cut short, and the
 * anchors of a rateless row. See the header for the outcomes.
 * @returns {{ action: "rated" | "unchanged" | "kept" | "nulled", next: number | null }}
 */
export function decideRow(row, rate, anchors = [], partial = false) {
  const stored = row.priceNative;
  const target = rate === null ? null : stableToNative(row.priceRaw, USDG_DECIMALS, rate);
  if (target !== null) {
    if (stored !== null && sameValue(stored, target)) return { action: "unchanged", next: stored };
    // A cut-short sample re-prices only what the band rejects.
    if (partial && plausibleStored(row.priceRaw, stored)) return { action: "kept", next: stored };
    return { action: "rated", next: target };
  }
  if (stored === null) return { action: "unchanged", next: null };
  if (plausibleStored(row.priceRaw, stored, anchors)) return { action: "kept", next: stored };
  return { action: "nulled", next: null };
}

/** Sticky hysteresis, the shape both app gates share: hold above `yieldAbove`, release at `resumeAt` or less. */
export class StickyGate {
  constructor(yieldAbove, resumeAt) {
    this.yieldAbove = yieldAbove;
    this.resumeAt = resumeAt;
    this.held = false;
  }

  /** Fold one lag reading in; true while the gate holds. */
  observe(lag) {
    if (lag > this.yieldAbove) this.held = true;
    else if (lag <= this.resumeAt) this.held = false;
    return this.held;
  }
}

export class UsageError extends Error {}

const FLAGS_WITH_VALUES = new Set([
  "--from-block",
  "--to-block",
  "--batch-blocks",
  "--pause-ms",
  "--reference-pool",
  "--statement-timeout-ms",
  "--journal",
]);

/** Parse argv (without node and the script). Throws UsageError; never touches the environment. */
export function parseArgs(argv) {
  const opts = { ...DEFAULTS, write: false, fromBlock: null, toBlock: null, journal: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--write") opts.write = true;
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else if (FLAGS_WITH_VALUES.has(arg)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) throw new UsageError(`${arg} needs a value`);
      i++;
      if (arg === "--reference-pool") {
        if (!/^0x[0-9a-fA-F]{40}$/.test(value)) throw new UsageError("--reference-pool must be a 20-byte hex address");
        opts.referencePool = value.toLowerCase();
        continue;
      }
      if (arg === "--journal") {
        if (value.trim() === "") throw new UsageError("--journal needs a file path");
        opts.journal = value;
        continue;
      }
      if (!/^\d+$/.test(value)) throw new UsageError(`${arg} must be a non-negative integer`);
      const n = Number(value);
      if (!Number.isSafeInteger(n)) throw new UsageError(`${arg} is out of range`);
      if (arg === "--from-block") opts.fromBlock = n;
      else if (arg === "--to-block") opts.toBlock = n;
      else if (arg === "--batch-blocks") {
        if (n < 1 || n > 5_000_000) throw new UsageError("--batch-blocks must be 1..5000000");
        opts.batchBlocks = n;
      } else if (arg === "--pause-ms") opts.pauseMs = n;
      else if (arg === "--statement-timeout-ms") {
        if (n < 1_000 || n > 600_000) throw new UsageError("--statement-timeout-ms must be 1000..600000");
        opts.statementTimeoutMs = n;
      }
    } else {
      throw new UsageError(`unknown argument ${arg}`);
    }
  }
  if (opts.fromBlock !== null && opts.toBlock !== null && opts.toBlock < opts.fromBlock) {
    throw new UsageError("--to-block must be >= --from-block");
  }
  if (opts.journal !== null && !opts.write) throw new UsageError("--journal applies only with --write");
  return opts;
}

/** The undo journal's header, and one change as a CSV line (keys are hex, values plain numbers). */
export const JOURNAL_HEADER = "tx_hash,log_index,fill_index,old_price_native,new_price_native";
export function journalLine(row, next) {
  const v = (x) => (x === null ? "" : String(x));
  return `${row.txHash},${row.logIndex},${row.fillIndex},${v(row.priceNative)},${v(next)}`;
}

/** A Postgres float8[] as node-pg parses it, or its text form ({0.1,0.2}). */
export function toNumberArray(v) {
  if (Array.isArray(v)) return v.map(Number).filter(Number.isFinite);
  if (typeof v !== "string") return [];
  const body = v.replace(/^\{|\}$/g, "");
  if (body === "") return [];
  return body.split(",").map(Number).filter(Number.isFinite);
}

// --------------------------------- the run ----------------------------------

export class RefusedError extends Error {}
export class AbortError extends Error {}

const SQL_ROWS = `SELECT tx_hash, log_index, fill_index, block_number, ts, contract, price_raw, price_native
  FROM nft_sales
 WHERE block_number >= $1 AND block_number <= $2 AND currency = $3`;

// Per distinct ts: `prices` is the sample HistoricalNativeUsd.ratesAt takes,
// the latest RATE_SAMPLE qualifying reference trades at or before ts within
// the age cap, in priceTrail's (ts, block, log_index) order. Only when that
// sample is empty, the anchors' trades: the same selection reaching
// ANCHOR_WINDOW_SEC back, and the earliest qualifying trades up to
// ANCHOR_WINDOW_SEC ahead (rateEvidence decides whether they bracket ts).
// OFFSET 0 keeps the planner from inlining the sample into each CASE (PG 16
// otherwise probes it three times per ts).
const SQL_RATES = `SELECT t.ts, s.prices,
       CASE WHEN cardinality(s.prices) = 0 THEN ARRAY(SELECT w.price FROM swaps w
              WHERE w.pair = $1 AND w.ts <= t.ts AND w.ts >= t.ts - $6
                AND w.price > 0 AND w.amount_native >= $4
              ORDER BY w.ts DESC, w.block DESC, w.log_index DESC
              LIMIT $5) END AS before_prices,
       CASE WHEN cardinality(s.prices) = 0 THEN ARRAY(SELECT w.price FROM swaps w
              WHERE w.pair = $1 AND w.ts > t.ts AND w.ts <= t.ts + $6
                AND w.price > 0 AND w.amount_native >= $4
              ORDER BY w.ts ASC, w.block ASC, w.log_index ASC
              LIMIT $5) END AS after_prices
  FROM unnest($2::bigint[]) AS t(ts)
 CROSS JOIN LATERAL (SELECT ARRAY(SELECT w.price FROM swaps w
              WHERE w.pair = $1 AND w.ts <= t.ts AND w.ts >= t.ts - $3
                AND w.price > 0 AND w.amount_native >= $4
              ORDER BY w.ts DESC, w.block DESC, w.log_index DESC
              LIMIT $5) AS prices
              OFFSET 0) AS s`;

/** The store floor: the earliest swap still stored, of any pair (idx_swaps_ts; 20 ms on the box). */
const SQL_FLOOR = "SELECT min(ts) AS floor FROM swaps";

const SQL_UPDATE = `UPDATE nft_sales AS s
   SET price_native = v.next
  FROM unnest($1::text[], $2::int[], $3::int[], $4::float8[], $5::float8[])
       AS v(tx_hash, log_index, fill_index, next, prev)
 WHERE s.tx_hash = v.tx_hash AND s.log_index = v.log_index AND s.fill_index = v.fill_index
   AND s.currency = $6
   AND s.price_native IS NOT DISTINCT FROM v.prev`;

function num(v) {
  return v === null || v === undefined ? null : Number(v);
}

/** A ts the rates read did not answer: no rate, no anchors. */
const NO_EVIDENCE = Object.freeze({ rate: null, partial: false, anchors: [] });

async function readMetaNumber(db, table, key) {
  const { rows } = await db.query(`SELECT value FROM ${table} WHERE key = $1`, [key]);
  const v = rows[0] ? Number(rows[0].value) : Number.NaN;
  return Number.isFinite(v) ? v : null;
}

/**
 * Hold until both lag gates release (or the dump window opens). Fails closed:
 * an unmeasurable lag holds, GATE_MAX_FAILURES of them in a row abort.
 * @returns {Promise<"go" | "window">}
 */
async function waitForGates(deps, state) {
  const { opts, log } = deps;
  for (;;) {
    const nowMs = deps.now().getTime();
    if (!state.held && state.probedAt !== null && nowMs - state.probedAt < GATE_PROBE_TTL_MS) return "go";
    let lags = null;
    try {
      const head = Number(await deps.headBlock());
      const dexLast = await readMetaNumber(deps.dex, "dex_meta", META_DEX_LAST_BLOCK);
      const explorerLast = await readMetaNumber(deps.explorer, "meta", META_EXPLORER_LAST_BLOCK);
      if (!Number.isFinite(head)) throw new Error("no chain head");
      if (dexLast === null) throw new Error(`dex_meta ${META_DEX_LAST_BLOCK} missing`);
      if (explorerLast === null) throw new Error(`meta ${META_EXPLORER_LAST_BLOCK} missing`);
      lags = { dex: Math.max(0, head - dexLast), explorer: Math.max(0, head - explorerLast) };
      state.failures = 0;
    } catch (err) {
      state.failures += 1;
      state.probedAt = null; // fail closed: no earlier reading lets the next batch through
      log(`  gate: lag unmeasurable (${err instanceof Error ? err.message : String(err)}), holding`);
      if (state.failures >= GATE_MAX_FAILURES) {
        throw new AbortError(`lag gates unmeasurable ${state.failures} times in a row`);
      }
    }
    if (lags !== null) {
      state.probedAt = nowMs;
      const dexHeld = state.dex.observe(lags.dex);
      const explorerHeld = state.explorer.observe(lags.explorer);
      if (!dexHeld && !explorerHeld) {
        if (state.held) log(`  gate: resuming (dex lag ${lags.dex}, explorer lag ${lags.explorer})`);
        state.held = false;
        return "go";
      }
      if (!state.held) {
        log(
          `  gate: holding (dex lag ${lags.dex}, yield above ${DEX_LAG_YIELD_BLOCKS}, resume at ${DEX_LAG_RESUME_BLOCKS}; ` +
            `explorer lag ${lags.explorer}, yield above ${EXPLORER_LAG_YIELD_BLOCKS}, resume at ${EXPLORER_LAG_RESUME_BLOCKS})`,
        );
      }
      state.held = true;
    }
    if (inDumpWindow(deps.now())) return "window";
    await deps.sleep(opts.gateSleepMs);
  }
}

function emptySummary(opts) {
  return {
    mode: opts.write ? "WRITE" : "DRY-RUN",
    fromBlock: null,
    toBlock: null,
    stoppedAtBlock: null,
    batches: 0,
    rows: 0,
    before: { priced: 0, sumNative: 0 },
    after: { priced: 0, sumNative: 0 },
    actions: { rated: 0, unchanged: 0, kept: 0, nulled: 0 },
    written: 0,
    casSkipped: 0,
    ratesUsed: { min: null, max: null },
    keptImpliedRate: { min: null, max: null },
    /** Rateless rows kept by the wide band alone: no whole bracket of stored trades. */
    keptWithoutAnchor: 0,
    /** Rows kept because their sample may have been cut short by the pruner (rateEvidence). */
    keptOnPartialSample: 0,
    /** The latest store floor read (unix seconds), null before any batch or with no swaps. */
    storeFloorTs: null,
    recentContracts: new Set(),
    changedContracts: new Set(),
  };
}

function widen(range, v) {
  range.min = range.min === null ? v : Math.min(range.min, v);
  range.max = range.max === null ? v : Math.max(range.max, v);
}

/**
 * The whole run against injected collaborators (the CLI passes pg clients, a
 * JSON-RPC head and the undo journal; tests pass fakes). `deps.journal(lines)`
 * must have the lines durably appended when it resolves; a write run without
 * it refuses. Throws RefusedError or AbortError; returns the summary, with
 * stoppedAtBlock set when the dump window ended it.
 */
export async function run(deps) {
  const { opts, log } = deps;
  if (inDumpWindow(deps.now())) {
    throw new RefusedError("inside the 00:30-05:45 UTC dump window: not starting");
  }
  if (opts.write && typeof deps.journal !== "function") {
    throw new RefusedError("a write run needs its undo journal");
  }
  const sessionSql = [
    `SET statement_timeout = ${Math.floor(opts.statementTimeoutMs)}`,
    "SET lock_timeout = '10s'",
    "SET extra_float_digits = 3",
    "SET application_name = 'repair-nft-usdg-prices'",
  ];
  if (!opts.write) sessionSql.push("SET default_transaction_read_only = on");
  const conns = deps.dex === deps.explorer ? [deps.explorer] : [deps.explorer, deps.dex];
  for (const db of conns) for (const sql of sessionSql) await db.query(sql);

  // The reference pool must pair WETH with USDG, or every rate would be wrong.
  const weth = String(opts.weth ?? "").toLowerCase();
  const { rows: poolRows } = await deps.dex.query(
    "SELECT version, token0, token1 FROM pairs WHERE address = $1",
    [opts.referencePool],
  );
  const pool = poolRows[0];
  const sides = pool ? [String(pool.token0).toLowerCase(), String(pool.token1).toLowerCase()].sort() : [];
  if (!weth || sides.length !== 2 || sides.join() !== [weth, USDG].sort().join()) {
    throw new RefusedError(`reference pool ${opts.referencePool} does not pair WETH with USDG in pairs`);
  }

  const summary = emptySummary(opts);
  let from = opts.fromBlock;
  let to = opts.toBlock;
  if (from === null || to === null) {
    const { rows } = await deps.explorer.query(
      "SELECT (SELECT min(block_number) FROM nft_sales) AS lo, (SELECT max(block_number) FROM nft_sales) AS hi",
    );
    if (from === null) from = num(rows[0]?.lo);
    if (to === null) to = num(rows[0]?.hi);
  }
  summary.fromBlock = from;
  summary.toBlock = to;
  if (from === null || to === null || to < from) {
    log("nft_sales holds nothing in range: nothing to do");
    return summary;
  }
  log(
    `${summary.mode}: USDG rows of nft_sales over blocks [${from}, ${to}], batch ${opts.batchBlocks} blocks, ` +
      `reference pool ${opts.referencePool}`,
  );

  const gateState = {
    dex: new StickyGate(DEX_LAG_YIELD_BLOCKS, DEX_LAG_RESUME_BLOCKS),
    explorer: new StickyGate(EXPLORER_LAG_YIELD_BLOCKS, EXPLORER_LAG_RESUME_BLOCKS),
    held: false,
    probedAt: null,
    failures: 0,
  };

  for (let a = from; a <= to; a += opts.batchBlocks) {
    const b = Math.min(to, a + opts.batchBlocks - 1);
    if (inDumpWindow(deps.now()) || (await waitForGates(deps, gateState)) === "window") {
      summary.stoppedAtBlock = a;
      log(`stopping at the dump window: rerun with --from-block ${a}${opts.toBlock !== null ? ` --to-block ${to}` : ""}`);
      return summary;
    }
    summary.batches += 1;
    const { rows: raw } = await deps.explorer.query(SQL_ROWS, [a, b, USDG]);
    if (raw.length === 0) {
      if (opts.pauseMs > 0 && b < to) await deps.sleep(opts.pauseMs);
      continue;
    }
    const rows = raw.map((r) => ({
      txHash: String(r.tx_hash),
      logIndex: Number(r.log_index),
      fillIndex: Number(r.fill_index),
      ts: Number(r.ts),
      contract: String(r.contract),
      priceRaw: String(r.price_raw),
      priceNative: num(r.price_native),
    }));

    const distinctTs = [...new Set(rows.map((r) => r.ts))].sort((x, y) => x - y);
    const { rows: rateRows } = await deps.dex.query(SQL_RATES, [
      opts.referencePool,
      distinctTs,
      RATE_MAX_AGE_SEC,
      RATE_MIN_NATIVE,
      RATE_SAMPLE,
      ANCHOR_WINDOW_SEC,
    ]);
    // After the rates: a prune in between only raises the floor, which trusts less.
    const { rows: floorRows } = await deps.dex.query(SQL_FLOOR);
    const floor = num(floorRows[0]?.floor);
    summary.storeFloorTs = floor;
    const evidenceAt = new Map();
    for (const r of rateRows) evidenceAt.set(Number(r.ts), rateEvidence(Number(r.ts), r, floor));

    const changes = [];
    const tally = { rated: 0, unchanged: 0, kept: 0, nulled: 0 };
    const recentFloor = Math.floor(deps.now().getTime() / 1000) - STATS_WINDOW_SEC;
    for (const row of rows) {
      const { rate, partial, anchors } = evidenceAt.get(row.ts) ?? NO_EVIDENCE;
      const { action, next } = decideRow(row, rate, anchors, partial);
      if (action === "kept") {
        if (rate !== null) summary.keptOnPartialSample += 1;
        else if (anchors.length === 0) summary.keptWithoutAnchor += 1;
      }
      tally[action] += 1;
      summary.rows += 1;
      if (row.priceNative !== null) {
        summary.before.priced += 1;
        summary.before.sumNative += row.priceNative;
      }
      if (next !== null) {
        summary.after.priced += 1;
        summary.after.sumNative += next;
      }
      if (action === "rated" && rate !== null) widen(summary.ratesUsed, rate);
      if (action === "kept" && row.priceNative > 0) {
        widen(summary.keptImpliedRate, Number(row.priceRaw) / 10 ** USDG_DECIMALS / row.priceNative);
      }
      if (action === "rated" || action === "nulled") {
        changes.push({ row, next });
        summary.changedContracts.add(row.contract);
        if (row.ts >= recentFloor) summary.recentContracts.add(row.contract);
      }
    }
    for (const k of Object.keys(tally)) summary.actions[k] += tally[k];

    let written = 0;
    if (opts.write) {
      for (let i = 0; i < changes.length; i += MAX_ROWS_PER_UPDATE) {
        const slice = changes.slice(i, i + MAX_ROWS_PER_UPDATE);
        // Journal first: a change is never applied before its old value is on disk.
        await deps.journal(slice.map((c) => journalLine(c.row, c.next)));
        await deps.explorer.query("BEGIN");
        try {
          const res = await deps.explorer.query(SQL_UPDATE, [
            slice.map((c) => c.row.txHash),
            slice.map((c) => c.row.logIndex),
            slice.map((c) => c.row.fillIndex),
            slice.map((c) => c.next),
            slice.map((c) => c.row.priceNative),
            USDG,
          ]);
          await deps.explorer.query("COMMIT");
          written += res.rowCount ?? 0;
        } catch (err) {
          await deps.explorer.query("ROLLBACK").catch(() => {});
          throw err;
        }
      }
      summary.written += written;
      summary.casSkipped += changes.length - written;
    }
    log(
      `[${a}-${b}] usdg=${rows.length} rated=${tally.rated} kept=${tally.kept} nulled=${tally.nulled} ` +
        `unchanged=${tally.unchanged}` +
        (opts.write ? ` written=${written}` : ""),
    );
    if (opts.pauseMs > 0 && b < to) await deps.sleep(opts.pauseMs);
  }
  return summary;
}

/** The closing report, one line per fact. */
export function formatSummary(s) {
  const fmt = (v) => (v === null ? "n/a" : Number(v.toPrecision(6)).toString());
  const lines = [
    `DONE (${s.mode}${s.mode === "DRY-RUN" ? ", nothing written" : ""}) blocks [${s.fromBlock}, ${s.toBlock}]` +
      (s.stoppedAtBlock !== null ? ` STOPPED before ${s.stoppedAtBlock}` : "") +
      ` batches=${s.batches} usdgRows=${s.rows}`,
    `  before: priced=${s.before.priced} sumNative=${s.before.sumNative}`,
    `  after:  priced=${s.after.priced} sumNative=${s.after.sumNative}` +
      (s.mode === "DRY-RUN" ? " (planned)" : s.casSkipped > 0 ? " (planned; see casSkipped)" : ""),
    `  rated=${s.actions.rated} unchanged=${s.actions.unchanged} kept=${s.actions.kept} nulled=${s.actions.nulled}` +
      (s.mode === "WRITE" ? ` written=${s.written} casSkipped=${s.casSkipped}` : ""),
    `  rates used (USD per native): ${fmt(s.ratesUsed.min)}..${fmt(s.ratesUsed.max)}; ` +
      `kept rows' implied rate: ${fmt(s.keptImpliedRate.min)}..${fmt(s.keptImpliedRate.max)} ` +
      `(${s.keptWithoutAnchor} kept by the wide band alone, with no whole bracket of stored trades within 14 days; ` +
      `${s.keptOnPartialSample} kept by the band beside a sample the pruner may have cut short)`,
    `  store floor (earliest stored swap): ${
      s.storeFloorTs === null ? "none" : new Date(s.storeFloorTs * 1000).toISOString()
    }; older rows can no longer be rated`,
    `  collections with a changed row: ${s.changedContracts.size}, inside the 30-day stats window: ${s.recentContracts.size} ` +
      "(NftStatsJob refreshes them on their next trade, an edge crossing or the cold rotation; see the header)",
  ];
  return lines.join("\n");
}

// ----------------------------------- CLI ------------------------------------

function usageText() {
  return (
    "Usage: node scripts/repair-nft-usdg-prices.mjs [--from-block N] [--to-block N] [--batch-blocks 20000]\n" +
    "         [--pause-ms 250] [--reference-pool 0x...] [--statement-timeout-ms 60000]\n" +
    "         [--write [--journal <new file>]]\n" +
    "  Dry-run by default (read-only sessions). --write applies the changes, journaling\n" +
    "  each row's old value first. See the file header."
  );
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`ERROR: ${err.message}\n`);
    console.error(usageText());
    process.exit(1);
  }
  if (opts.help) {
    console.log(usageText());
    return;
  }
  if (inDumpWindow(new Date())) {
    console.error("REFUSED: inside the 00:30-05:45 UTC dump window. Run it outside the window.");
    process.exit(2);
  }

  const { config: loadDotenv } = await import("dotenv");
  const here = path.dirname(fileURLToPath(import.meta.url));
  loadDotenv({ path: path.join(here, "..", ".env") });
  const explorerUrl = process.env.EXPLORER_DATABASE_URL?.trim();
  const dexUrl = process.env.DEX_DATABASE_URL?.trim();
  const rpcUrl = process.env.RPC_URL?.trim();
  const weth = process.env.WRAPPED_NATIVE_ADDRESS?.trim();
  const missing = [
    ["EXPLORER_DATABASE_URL", explorerUrl],
    ["DEX_DATABASE_URL", dexUrl],
    ["RPC_URL", rpcUrl],
    ["WRAPPED_NATIVE_ADDRESS", weth],
  ].filter(([, v]) => !v).map(([k]) => k);
  if (missing.length > 0) {
    console.error(`ERROR: ${missing.join(", ")} not set in backend/.env`);
    process.exit(1);
  }
  const rpcHost = (() => {
    try {
      return new URL(rpcUrl).host || "(no host)";
    } catch {
      return "(unparseable RPC_URL)";
    }
  })();

  let rpcId = 0;
  const headBlock = async () => {
    const res = await fetch(rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "eth_blockNumber", params: [] }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${rpcHost}`);
    const body = await res.json();
    if (body.error) throw new Error(`eth_blockNumber from ${rpcHost}: ${JSON.stringify(body.error)}`);
    return Number.parseInt(body.result, 16);
  };

  // The undo journal: a NEW file ("wx" refuses an existing one), opened before
  // any connection, each slice appended and flushed before its UPDATE.
  let journal;
  if (opts.write) {
    const journalPath = path.resolve(
      opts.journal ?? `nft-usdg-repair-${new Date().toISOString().replace(/[:.]/g, "-")}.csv`,
    );
    let fd;
    try {
      fd = openSync(journalPath, "wx");
    } catch (err) {
      console.error(`ERROR: cannot create the undo journal ${journalPath}: ${err.message}`);
      process.exit(1);
    }
    writeSync(fd, `${JOURNAL_HEADER}\n`);
    fsyncSync(fd);
    journal = async (lines) => {
      writeSync(fd, `${lines.join("\n")}\n`);
      fsyncSync(fd);
    };
    console.log(`undo journal: ${journalPath}`);
  }

  const { default: pg } = await import("pg");
  const explorer = new pg.Client({ connectionString: explorerUrl });
  const dex = dexUrl === explorerUrl ? explorer : new pg.Client({ connectionString: dexUrl });

  let code = 0;
  try {
    await explorer.connect();
    if (dex !== explorer) await dex.connect();
    const summary = await run({
      opts: { ...opts, weth },
      explorer,
      dex,
      headBlock,
      journal,
      now: () => new Date(),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      log: (line) => console.log(line),
    });
    console.log(formatSummary(summary));
    if (summary.stoppedAtBlock !== null) code = 3;
  } catch (err) {
    console.error(`${err instanceof RefusedError ? "REFUSED" : "ABORTED"}: ${err instanceof Error ? err.message : String(err)}`);
    code = err instanceof RefusedError ? 2 : 4;
  } finally {
    await explorer.end().catch(() => {});
    if (dex !== explorer) await dex.end().catch(() => {});
  }
  process.exit(code);
}

// Run only when executed, so tests can import the pure pieces and run().
const invokedDirectly = (() => {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (invokedDirectly) await main();
