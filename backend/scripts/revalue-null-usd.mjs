/**
 * Re-value the WETH-pool swaps that were stored without USD (amount_usd NULL)
 * at the native/USD rate in force at each trade's block, in `swaps` and in its
 * permanent twin `swap_archive`, and fold the new USD into the rollups live
 * ingest would have fed: pair_hourly, pair_trader_stats and candles. This is
 * b2 of the pricing design (batch5/pricing-design.md, section 5). BUILT, NOT
 * RUN with --write: running it is an owner decision.
 *
 * WHY. A WETH-pool swap's USD is its WETH leg times the ETH/USD rate
 * (PriceService.valueSwap). Before PR #115, getNativeUsd() judged the
 * reference pool against the wall clock and gave null once the pool's last
 * stored trade was more than a day old. Three populations were stored with
 * no rate:
 *   - W1, the swaps of 2026-09-15 20:07Z to 09-19 00:07Z (blocks
 *     63,924,933-66,641,529, design 3.3): 8,725,388 of the window's 9,076,346
 *     WETH-pool swaps. The design took W1 for a live catch-up, but GapReplayer
 *     stored nearly all of it (review b2r2l1-1). The live tail of the
 *     09-15..09-22 resync skipped ahead, storing only 400-block warmup
 *     windows and recording the blocks between them as ingest gaps. The
 *     replayer drained those gaps oldest first in the frozen week of
 *     09-25..09-30. W1 runs from where it was at about 09-26 01Z, when the
 *     reference pool's last trade, at the frozen head of 09-25 01:11Z, turned
 *     a day old, to where it was at 09-30 22:15Z, when the live tail resumed.
 *     The insert transactions show it: W1's replayed rows carry xmin
 *     75.0M-79.45M, between the live tail's rows of 09-25 01:11Z (74.30M) and
 *     of 10-01 04:47Z (79.55M), and they make up 90-100% of the WETH-pool
 *     targets in each of seven 20,000-block slices.
 *   - The other gap replays stored while the reference was a day old (about
 *     5.7M rows of 09-05..09-15, design 3.3).
 *   - Every gap replay since PR #115 (deployed 2026-10-08 05:47Z). b1 judges
 *     the reference at the trade's block time; for an old range it lies in
 *     the trade's future, so a replayed WETH-pool swap is stored without USD
 *     instead of at today's rate. That day the replayer was draining W2
 *     (09-25..10-01, blocks ~71.83M-77.17M) newest first; blocks
 *     77,015,013-77,032,999 held about 44,900 WETH-pool swaps, all without USD.
 * Their WETH legs are still in `swaps`, which the box prunes past 1,080 hours
 * (45 days, SwapPruner every 15 minutes). `swap_archive` keeps no raw amounts,
 * so a row whose raw twin has left `swaps` can no longer be revalued.
 *
 * DOCTRINE (repair-nft-usdg-prices.mjs): standalone operator script, plain
 * Node ESM, no imports from src/. Where behaviour must match the app, the src
 * file is cited and the semantics are MIRRORED, not imported; the test suite
 * pins every mirrored constant against its source.
 *   - value: the WETH branch of PriceService.valueSwap, src/pricing/
 *     PriceService.ts, with ethUsd = the trade's rate. amount_usd =
 *     amount_native * rate (the stored WETH leg, wethAdj there) and price_usd
 *     = price * rate where the stored `price` (WETH per token) is set AND was
 *     dust-checked against the pool its trade met (PRICE BASIS), else NULL.
 *     Same operands in the same order, so a revalued row equals, to the bit,
 *     the row the live tail would have written at that rate; a replayed row
 *     whose price was checked against a later pool gets its USD only.
 *   - rate at a moment: HistoricalNativeUsd.ratesAt, src/pricing/
 *     HistoricalNativeUsd.ts, over the trail PgSwapRepository.priceTrail
 *     reads (src/database/repositories/PgDexRepositories.ts): the median of
 *     the latest 5 reference trades at or before the swap's ts and no older
 *     than 900 s, each worth at least 0.01 WETH and priced above 0. The rate
 *     is 1 / median, and null outside 50..50,000 USD per ETH. The reference
 *     pool's `price` is WETH per USDG, computed from each trade's own legs.
 *   - reference pool: the v4 native ETH/USDG pool KNOWN_NATIVE_USD_V4_POOLS
 *     lists (src/pricing/PriceService.ts; PoolId 0xbac3…bde551, stored as pair
 *     0xbac3aa3b…e954e592), the reference on 2026-10-08. --reference-pool
 *     names another; it must pair WETH with USDG in `pairs`, or the run
 *     refuses.
 *   - rollups, folded from the swaps the UPDATE actually changed (its
 *     RETURNING set) inside the same transaction, so each lands exactly once:
 *       pair_hourly: volume_usd += amount_usd per (pair, hour)
 *         (VolumeRollupService.applyMany). An hour already pruned
 *         (HOURLY_STATS_RETENTION_DAYS, 30 on the box) is not recreated.
 *       pair_trader_stats: buy_volume_usd or sell_volume_usd += amount_usd,
 *         with the trader and side TraderRollupService.applyMany derives: the
 *         base is the non-WETH side, base leaving the pool is a buy, and the
 *         trader is the recipient, else the sender, lowercased, kept only as a
 *         20-byte hex address. Counts, net_native and first/last ts already
 *         counted the swap at ingest and do not move.
 *       candles: each revalued swap with a price_usd above 0 is folded into
 *         its six buckets as CandleRollupService.applyMany folds a live one
 *         (USD price, USD volume, open and close by chain position) and
 *         written with PgCandleRepository.touchMany's upsert, whose
 *         (block, log_index) guards settle open and close against whatever
 *         the bucket already holds. Fine buckets (1m/5m/15m) older than
 *         CANDLE_FINE_RETENTION_DAYS (30 on the box) are skipped, since
 *         CandlePruner deletes them; coarse buckets are kept forever. The
 *         cut is taken at each transaction, not once per run: a run held
 *         past CandlePruner's hourly pass would otherwise recreate a deleted
 *         bucket holding only the revalued swaps.
 *     trader_pnl is not touched: the #96 reseed replays the revalued archive.
 *   - DEX live-lag gate, src/indexer/dexLivePriority.ts: lag is head minus
 *     dex_meta lastProcessedBlock; sticky, holding above 500 and resuming at
 *     350 or less. Explorer lag gate, src/indexer/explorerLagGate.ts: lag is
 *     head minus meta explorerLastBlock; sticky, 2,000 / 500. Both share the
 *     box's Postgres and disk with this script. Both are consulted before
 *     every batch and before every transaction after a batch's first, and
 *     unlike the app's gates they fail CLOSED: a missing watermark, an
 *     unreachable node or a stopped explorer holds the run, and five failed
 *     probes in a row end it.
 *   - dump window: the run refuses to start, and stops before its next
 *     transaction, inside 00:30-05:45 UTC (the nightly backup).
 *
 * CANDLES ARE FOLDED, NOT REBUILT. The design rebuilds each touched bucket
 * from `swaps` with the USD-only candle SQL after each day. This script folds
 * the revalued swaps into their buckets in the transaction that revalues them
 * instead, which ends in the same candle wherever the stored bucket matched
 * its swaps, and is safe where a rebuild is not:
 *   - atomic: a crash between the UPDATE and a deferred rebuild would leave
 *     the bucket stale, and no rerun would revisit it (its swaps no longer
 *     read NULL);
 *   - concurrent writers: a rebuild replaces the row, so a priced swap that
 *     the live tail, a V4SwapReconciler refill or a replay folds into the same
 *     bucket between the rebuild's read and its write is lost; the guarded
 *     upsert composes;
 *   - the store floor: a coarse bucket that straddles it has lost swaps a
 *     rebuild would drop; the fold leaves them in.
 * Its cost: a coarse bucket is written once per transaction that touches it
 * rather than once a day. Transactions take a batch's changes in (pair,
 * block, log_index) order, so one pair's swaps share a transaction: blocks
 * 76,950,000-76,959,999 (W2, replayed since #115) hold 29,616 targets, 11,972
 * of them v4 swaps that get a price_usd (PRICE BASIS), which make about 5,671
 * candle writes over 5,641 buckets in 15 transactions. --undo, which cannot
 * fold a swap back out of a high or a low, does rebuild (see UNDO), and only
 * buckets the live tail has left (LIVE CANDLES).
 *
 * COST. Each revalued swap is an UPDATE of a `swaps` row and of its archive
 * twin, plus ~0.2 candle (none in W1, whose rows get no price_usd), ~0.2
 * pair_trader_stats and ~0.04 pair_hourly writes (the slice above). The two
 * UPDATEs are not HOT in practice (full pages: nft_sales' keyed UPDATE of
 * #112 was 0.4% HOT), so each writes a new tuple and an entry in every index
 * (6 on swaps, 4 on swap_archive) and leaves a dead tuple for VACUUM. On the
 * box that kind of UPDATE costs ~4 KB of WAL a row (nft_sales' was 4,076 B; a
 * swap_archive INSERT is 4,426 B), so expect ~8-10 KB per revalued swap,
 * against ~314 GB a day the server writes anyway (pg_stat_wal,
 * 2026-09-03..10-08). The closing report gives the run's elapsed time and the
 * server's WAL over it: run a bounded --from-block / --to-block pilot first
 * and extrapolate.
 *
 * PRICE BASIS (priceCheckedAtTrade; reviews b2r1l2-1 and b2r2l1-1). Ingest
 * nulls a WETH swap's `price` when it lies more than 50x off the ratio of the
 * pool row it is handed (priceNearReserveRatio), so a stored price is only as
 * good as that row. A gap replay is handed the row as the replay finds it,
 * days after the trade: PairRepository.updateReserves and updateV3State keep
 * only the newest block's state, and before #115 every v4 swap was checked
 * against the row PairService.getKnown caches.
 *   - The replays of 2026-09-13 nulled 69.8% of their v2 prices, most of them
 *     honest (that day's live v2 swaps: 0.6%), and kept dust prints the
 *     trade's pool would have refused (2.25e-12 WETH per token in an hour
 *     whose median was 1.46e-6).
 *   - W1's replays were checked against the pool rows as of the frozen head
 *     (09-25 01:11Z). In seven 20,000-block slices they nulled 6.9% of their
 *     v2 prices (the warmup windows: 0.7%), and they kept prints such as swap
 *     65505888-28 on a v2 pool: 3.90e-5 WETH per token between neighbours at
 *     9.6e-8 and 4.1e-7, which passed only because it lay 49.9x off the
 *     frozen head's ratio. Priced, it would be the high of its 1h, 4h and 1d
 *     candles, ~95x the hour's median, and coarse candles are kept forever.
 * #115 gives a stable-quoted replay no USD price (its 900 s rule), and its
 * follow-up 4 says a replayed WETH price needs that rule or a trade-time state
 * before it carries USD. So price_usd is written only where the price was
 * checked against the pool the trade met: on a v4 pool from block 71,826,487
 * (W2's first) on. Above block 71,826,526, where the node stopped on 09-25,
 * W2 was first stored after the live tail resumed on 09-30 22:15Z, and a
 * replay of it before #115 had a fresh reference and valued it at the
 * then-live rate. So every v4 target there is a gap replay since #115, its
 * first hours included (replayed on 10-08 from the low end of the gap row the
 * live tail recorded on 09-30), and SwapIndexer checks each against the pool
 * as that swap left it: the post-swap state its Swap event reports, or the
 * stored row for a swap that reports no active liquidity. In W2's replays
 * 0.1% are nulled, as live, and none of 215,685 is 50x off both its
 * neighbours. Every other target (W1, the other replays of 08-24..09-25 on any
 * version, and the v2 and v3 replays since #115) gets its amount_usd but no
 * price_usd, so no candle. That includes W1's warmup windows, which the live
 * tail did check: no stored column tells them from the replays around them.
 * Such a row keeps its price, and amount_usd set with price set and price_usd
 * NULL is a state ingest never writes on a WETH pool, so a later pass with a
 * trade-time or neighbour basis can find it.
 *
 * WHAT A ROW BECOMES (decideRow). The targets are the swaps of pools that
 * have WETH, by address, on one side, with amount_usd NULL, read by block
 * range from `swaps`, and each one's swap_archive twin (same block,
 * log_index, tx_hash and pair, amount_usd NULL, same amount_native):
 *   - a rate at its ts: "rated", valued as above (price_usd per PRICE BASIS);
 *   - no rate: "norate", left NULL. The reference pool has no stored trades
 *     from 2026-08-26 to 09-04, so the ~1.0M replayed rows of 08-24..09-04
 *     stay NULL;
 *   - amount_native NULL: "nonative", left NULL (valueSwap always sets it for
 *     a WETH pool; such a row predates it);
 *   - price_usd set although amount_usd is NULL: "inconsistent", left alone
 *     (valueSwap sets both or neither);
 *   - within 30,000 blocks above an ingest gap (INGEST GAPS), or less than a
 *     day and an hour older than the live tail's newest swap (LIVE CANDLES):
 *     "deferred".
 *
 * THE STORE FLOOR is the earliest swap still stored, read after each batch's
 * rates. The pruner deletes everything older than SWAP_RETENTION_HOURS in
 * 15-minute passes, in no particular order within a pass, so the trades
 * within an hour of the floor may be partly deleted. A batch whose earliest
 * swap needs reference trades less than an hour above the floor stops the run
 * (exit 5) with the first block that is still safe: the pruner has reached the
 * run's cursor, and the rows below that block can no longer be rated as the
 * app would rate them. Without --from-block the run starts at that safe block.
 * Two states break the floor's meaning, so do not run during them: the pruner
 * draining a backlog (after SWAP_RETENTION_HOURS is lowered or the pruner was
 * held: it deletes in arbitrary order, leaving holes above the floor), and a
 * gap replay of a range older than the retention (it lowers the floor until
 * the pruner's next pass).
 *
 * INGEST GAPS. A range still owed to GapReplayer (an ingest_gaps row, pending
 * or parked) holds none of its swaps yet, the reference pool's included, so a
 * rate whose 900 s window reaches into one could come from a cut-short
 * sample. A row less than 30,000 blocks above any gap row's range (900 s is
 * ~9,000 blocks at ~10 blocks/s) is deferred: a run after the gap has drained
 * rates it. The replayer drains W2 newest first and each gap row from its low
 * end, and a chunk it has replayed but not yet removed from the row still
 * lies inside the row, so this also defers the rows of the range the replayer
 * is writing now.
 *
 * LIVE CANDLES (review b2r3l1-1). The live tail folds each priced swap into
 * its six buckets in the transaction that stores it (CandleRollupService into
 * touchMany), so the buckets of its newest trades take a fold every few
 * seconds, and V4SwapReconciler's trailing sweep, 2,000 blocks (~200 s)
 * behind the watermark, folds refills into them too. The forward fold
 * composes with theirs; undo step 2 does not. Its upsert replaces a bucket
 * with what the statement's snapshot of `swaps` holds, so a fold committed
 * after that snapshot is overwritten and lost from the coarse candles, which
 * are kept forever, and its delete drops a bucket whose only priced swaps in
 * the snapshot were the restored ones, live fold and all. Such targets occur:
 * since #115 a swap replayed more than 15 minutes after the reference pool's
 * latest stored trade is stored without USD on a WETH pool, and GapReplayer
 * drains the newest gaps first, so a morning's skip is replayed that day. So
 * a target less than LIVE_CUT_SEC (a day, the longest bucket, and an hour)
 * older than the live tail's newest swap is deferred (the cut is taken once
 * per run) and a later run rates it, and the undo refuses, with nothing
 * written, a journal holding one. The live tail's place is the newest stored
 * swap, never later than the clock, rather than the clock: a stalled node
 * (09-15, 09-25) stops the live tail inside a day it has not finished.
 *
 * IDEMPOTENT and CHECKPOINTABLE. Every UPDATE is a compare-and-set on what
 * was read (amount_usd and price_usd NULL, amount_native and price unchanged),
 * so a second run finds nothing to do and writes nothing, and a row another
 * writer changed in between is skipped and counted, never overwritten. A
 * stopped run resumes with the --from-block it prints; the batches before it
 * are re-scanned only if it is omitted.
 *
 * NOT TOUCHED: pools without WETH (USDG pools are a-bf, an owner call), rows
 * that already carry USD (the optional --rate-correct of design item (c) is
 * out of scope by owner ruling), trader_pnl, pair_stats_24h and
 * token_listings (every target is more than a day older than the live tail's
 * newest swap, LIVE CANDLES), alerts.
 *
 * SEQUENCING and DEADLINES. Rows leave `swaps` 45 days after their trade: the
 * 09-05..09-09 replays from about 10-20, W1 from about 10-30 20:07Z. W2 is in
 * scope as the replayer stores it; rows near the range it is draining are
 * deferred, so run again once ingest_gaps has drained.
 *
 * USAGE
 *   node scripts/revalue-null-usd.mjs [--from-block N] [--to-block N]
 *     [--batch-blocks 10000] [--tx-rows 2000] [--pause-ms 250]
 *     [--reference-pool 0x...] [--fine-candle-days 30]
 *     [--statement-timeout-ms 60000] [--write [--journal <file>]]
 *   node scripts/revalue-null-usd.mjs --undo <journal> [--tx-rows 2000]
 *     [--pause-ms 250] [--fine-candle-days 30] [--statement-timeout-ms 60000]
 *     [--write]
 *
 * The default is a DRY-RUN: the same reads in read-only sessions, nothing
 * written, and a per-day plan. --write applies each batch's changes in
 * transactions of at most --tx-rows (1,000..5,000) swaps, and first appends
 * every changed row's key with its old and new values to an UNDO JOURNAL, a
 * new CSV file (default revalue-null-usd-<time>.csv in the working directory;
 * an existing file is refused). A slice's lines are all on disk, written in
 * full and flushed, before the transaction that applies them, or the run
 * ends there (appendToJournal; review b2r2l1-2). About 110 bytes a row: W1
 * and the replays make ~1.6 GB.
 * The block range defaults to every block in `swaps`, from the safe floor
 * block (THE STORE FLOOR) to 2,000 blocks below the DEX watermark (the margin
 * V4SwapReconciler keeps from the live tail); in any range, the swaps of the
 * live tail's last day and hour are deferred (LIVE CANDLES). Reads
 * DEX_DATABASE_URL (swaps, swap_archive, pairs, pair_hourly,
 * pair_trader_stats, candles, ingest_gaps, dex_meta), EXPLORER_DATABASE_URL
 * (meta), RPC_URL (the chain head, for the gates) and WRAPPED_NATIVE_ADDRESS
 * from backend/.env. Connection strings are never printed, and of RPC_URL only
 * the host.
 *
 * UNDO (--undo <journal>, dry-run unless --write) first reads the whole
 * journal and refuses it, with nothing written, if any line cannot be read
 * (review b2r1l1-3). A torn LAST line is a crash, or a disk that filled,
 * while the forward run appended a slice, whose transaction never ran (a
 * slice is applied only once all its lines are on disk), so that line can be
 * removed and the undo rerun. It also refuses a journal whose newest swap is
 * less than LIVE_CUT_SEC older than the live tail's newest swap (LIVE
 * CANDLES; a forward run journals none), saying when to rerun. Then:
 *   1. per --tx-rows lines, in one transaction: each swap still holding the
 *      journaled new values gets its old ones back, the archive twin likewise
 *      (also when the raw swap has since been pruned), and pair_hourly and
 *      pair_trader_stats lose exactly the USD those swaps added (folded from
 *      that UPDATE's RETURNING set, so a rerun subtracts nothing twice);
 *   2. then every bucket the journal touches is rebuilt from `swaps` with the
 *      USD-only candle SQL of PgSwapRepository.candles (plus the rollup's
 *      price > 0 rule) as an authoritative replace, and deleted where no
 *      priced swap is left. Fine buckets past their retention are left as
 *      they are, and so is a bucket that starts below the store floor or
 *      less than FLOOR_MARGIN_SEC above it, the hour the pruner may be
 *      deleting in. The floor is read again before each statement pair that
 *      rebuilds (REBUILD_KEYS_PER_STATEMENT buckets), and the retention
 *      before each transaction, after the gates, since both move while a run
 *      is held (review b2r1l1-1).
 * A swap pruned since the forward run keeps its pair_trader_stats share (the
 * trader and side come from the swap row) and its coarse buckets. A rerun
 * redoes step 2 whole. Several journals can be undone in any order: each
 * restores and subtracts only its own swaps, and each rebuild reads the
 * swaps as they are then. An undo that stops or aborts after step 1 has
 * begun must be rerun before any forward run: a forward run would fold the
 * restored swaps again into candles step 2 has not rebuilt. Like a forward
 * run, do not undo while the pruner drains a backlog (THE STORE FLOOR).
 *
 * EXIT: 0 done; 1 usage or configuration; 2 refused, nothing written (dump
 * window at start, the reference pool check, an unreadable journal or one
 * the live tail's buckets still hold); 3
 * stopped at the dump window mid-run (rerun with the printed --from-block, or
 * rerun the --undo); 4 aborted (gates unmeasurable, database error; an undo:
 * rerun it); 5 stopped at the store floor (rerun with the printed
 * --from-block).
 */

import { Buffer } from "node:buffer";
import {
  accessSync,
  constants as fsConstants,
  createReadStream,
  fsyncSync,
  openSync,
  realpathSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

// --------------------------------- constants --------------------------------

/** Global Dollar (Paxos): KNOWN_STABLECOIN_ADDRESSES, src/pricing/PriceService.ts. */
export const USDG = "0x5fc5360d0400a0fd4f2af552add042d716f1d168";
/** First 20 bytes of the KNOWN_NATIVE_USD_V4_POOLS PoolId: the v4 pool's `pairs.address`. */
export const DEFAULT_REFERENCE_POOL = "0xbac3aa3b91584a53a579b3c999a56756e954e592";
/** HistoricalNativeUsd: HISTORICAL_RATE_MAX_AGE_SEC, _MIN_NATIVE, _SAMPLE, TRAIL_LIMIT and the band. */
export const RATE_MAX_AGE_SEC = 900;
export const RATE_MIN_NATIVE = 0.01;
export const RATE_SAMPLE = 5;
export const TRAIL_LIMIT = 50_000;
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
/** CandleRepository: PERSISTED_CANDLE_INTERVALS and FINE_CANDLE_INTERVALS. */
export const PERSISTED_CANDLE_INTERVALS = Object.freeze([60, 300, 900, 3600, 14400, 86400]);
export const FINE_CANDLE_INTERVALS = Object.freeze([60, 300, 900]);
const FINE_INTERVALS = new Set(FINE_CANDLE_INTERVALS);
/** A swap whose rate needs reference trades less than this far above the store floor stops the run. */
export const FLOOR_MARGIN_SEC = 3_600;
/** Without --from-block the run starts this much further up, so one prune pass (15 min) cannot stop it at once. */
export const SAFE_START_SLACK_SEC = 1_800;
/** Without --to-block the run ends this far below the DEX watermark (V4SwapReconciler RECONCILE_HIGH_MARGIN_BLOCKS). */
export const HIGH_MARGIN_BLOCKS = 2_000;
/**
 * LIVE CANDLES (review b2r3l1-1): a target must be this much older than the
 * live tail's newest swap. A day, the longest bucket, so all six of its
 * buckets have closed, and an hour, so V4SwapReconciler's trailing sweep
 * (HIGH_MARGIN_BLOCKS, ~200 s, below the watermark) has left them too.
 */
export const LIVE_CUT_SEC = 86_400 + 3_600;
/** A fine bucket must start this far inside its retention to be written (CandlePruner runs hourly). */
export const FINE_RETENTION_MARGIN_SEC = 3_600;
/** A swap this close above an ingest gap waits for the gap (900 s is ~9,000 blocks at ~10/s). */
export const GAP_GUARD_BLOCKS = 30_000;
/**
 * W2's first block (design 3.3): from here on every v4 target is a gap replay
 * since #115, whose price was checked against the pool as its trade left it
 * (PRICE BASIS). Below it every target is a replay checked against a later
 * pool row, W1 included (review b2r2l1-1).
 */
export const V4_TRADE_STATE_FROM_BLOCK = 71_826_487;
/** Bounds of --tx-rows: swaps per transaction. */
export const MIN_TX_ROWS = 1_000;
export const MAX_TX_ROWS = 5_000;
/** A gate probe this fresh is reused rather than repeated (explorerLagGate's probe TTL idea). */
export const GATE_PROBE_TTL_MS = 10_000;
/** Consecutive failed gate probes that end the run. */
export const GATE_MAX_FAILURES = 5;
/** Undo: candle buckets rebuilt per statement (a 1d bucket of a busy pair reads tens of thousands of swaps). */
export const REBUILD_KEYS_PER_STATEMENT = 100;
/** Attempts per transaction when Postgres aborts it for a deadlock, a serialization failure or a lock timeout. */
export const TX_MAX_ATTEMPTS = 3;
const RETRYABLE_SQLSTATES = new Set(["40P01", "40001", "55P03"]);
/** TraderRollupService: a trader is a lowercase 20-byte hex address. */
const TRADER_RE = /^0x[a-f0-9]{40}$/;

export const DEFAULTS = Object.freeze({
  batchBlocks: 10_000,
  txRows: 2_000,
  pauseMs: 250,
  statementTimeoutMs: 60_000,
  gateSleepMs: 5_000,
  fineCandleDays: 30,
  referencePool: DEFAULT_REFERENCE_POOL,
});

// ------------------------------ pure functions ------------------------------

/** Mirror of median, src/pricing/HistoricalNativeUsd.ts. */
export function median(values) {
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/**
 * The trail PgSwapRepository.priceTrail returns, from SQL_TRAIL's rows: the
 * rows before the span (the latest RATE_SAMPLE, read newest first), then the
 * span, in (ts, block, log_index) order. Sorted here rather than trusting
 * UNION ALL to keep each leg's ORDER BY.
 * @returns {{ ts: number, price: number }[]}
 */
export function orderTrail(rows) {
  const chain = (a, b) => a.ts - b.ts || a.block - b.block || a.logIndex - b.logIndex;
  const all = rows.map((r) => ({
    ts: Number(r.ts),
    block: Number(r.block),
    logIndex: Number(r.log_index),
    price: Number(r.price),
    leg: Number(r.leg),
  }));
  const before = all.filter((r) => r.leg === 0).sort(chain);
  const inSpan = all.filter((r) => r.leg === 1).sort(chain);
  return [...before, ...inSpan].map((r) => ({ ts: r.ts, price: r.price }));
}

/**
 * The native/USD rate at each wanted ts, from a trail read for
 * [min(wanted) - RATE_MAX_AGE_SEC, max(wanted)]: the loop of
 * HistoricalNativeUsd.ratesAt, line for line, after its priceTrail read.
 * @returns {Map<number, number | null>}
 */
export function ratesFromTrail(trail, wantedTs) {
  const wanted = [...new Set(wantedTs)].sort((a, b) => a - b);
  const out = new Map(wanted.map((t) => [t, null]));
  if (wanted.length === 0) return out;
  const fromTs = wanted[0];
  const toTs = wanted[wanted.length - 1];
  const inSpan = trail.reduce((n, r) => (r.ts >= fromTs ? n + 1 : n), 0);
  const knownThrough = inSpan >= TRAIL_LIMIT ? trail[trail.length - 1].ts : toTs;

  let last = -1;
  for (const t of wanted) {
    while (last + 1 < trail.length && trail[last + 1].ts <= t) last++;
    if (last < 0 || t > knownThrough) continue;
    const sample = [];
    for (let k = last; k >= 0 && sample.length < RATE_SAMPLE; k--) {
      if (t - trail[k].ts > RATE_MAX_AGE_SEC) break;
      sample.push(trail[k].price);
    }
    if (sample.length === 0) continue;
    const rate = 1 / median(sample);
    if (Number.isFinite(rate) && rate >= MIN_ETH_USD && rate <= MAX_ETH_USD) out.set(t, rate);
  }
  return out;
}

/**
 * Was this target's stored price dust-checked against the pool its trade met
 * (PRICE BASIS in the header)? Only a v4 target's from W2's first block on,
 * checked by a replay since #115 against the pool as the swap left it. Every
 * other target is a replay checked against a later pool row: W1's, stored in
 * the frozen week against the rows of 09-25 (review b2r2l1-1), like the rest.
 * `row` is { block, version }.
 */
export function priceCheckedAtTrade(row) {
  return row.version === "v4" && row.block >= V4_TRADE_STATE_FROM_BLOCK;
}

/**
 * What one WETH-pool swap stored without USD becomes at `rate` (null = no
 * rate at its ts). The WETH branch of PriceService.valueSwap with ethUsd =
 * rate: amountUsd = wethAdj * ethUsd and priceUsd = price * ethUsd where the
 * price is set, wethAdj being the stored amount_native and price the stored
 * (dust-checked) ratio. A price checked against a later pool than the
 * trade's (priceCheckedAtTrade) gets no priceUsd: the row keeps its USD only.
 * @returns {{ action: "rated" | "norate" | "nonative", amountUsd: number | null, priceUsd: number | null }}
 */
export function decideRow(row, rate) {
  if (rate === null || rate === undefined) return { action: "norate", amountUsd: null, priceUsd: null };
  if (row.amountNative === null || !Number.isFinite(row.amountNative)) {
    return { action: "nonative", amountUsd: null, priceUsd: null };
  }
  return {
    action: "rated",
    amountUsd: row.amountNative * rate,
    priceUsd: row.price !== null && priceCheckedAtTrade(row) ? row.price * rate : null,
  };
}

/** True inside the nightly dump window, 00:30:00 through 05:45:59 UTC. */
export function inDumpWindow(date) {
  const minute = date.getUTCHours() * 60 + date.getUTCMinutes();
  return minute >= DUMP_WINDOW_FIRST_MINUTE && minute <= DUMP_WINDOW_LAST_MINUTE;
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

/** TraderRollupService.baseIsToken0: the non-WETH side is the base; with WETH on neither, token0. */
export function baseIsToken0(token0, token1, weth) {
  if (token1 === weth) return true;
  if (token0 === weth) return false;
  return true;
}

/** TraderRollupService: base leaving the pool (its amount out > 0) is a trader buy. */
export function isBuy(row, weth) {
  const baseOut = Number(baseIsToken0(row.token0, row.token1, weth) ? row.amount0Out : row.amount1Out);
  return baseOut > 0;
}

/** TraderRollupService: recipient, else sender, lowercased; null unless a 20-byte hex address. */
export function traderOf(row) {
  const trader = (row.recipient || row.sender || "").toLowerCase();
  return TRADER_RE.test(trader) ? trader : null;
}

/** (block, log_index) order: swapOrder.chainBefore. */
function chainBefore(a, b) {
  return a.block !== b.block ? a.block < b.block : a.logIndex < b.logIndex;
}

/**
 * The rollup deltas of a set of changed swaps, each { pair, block, logIndex,
 * ts, amountUsd, priceUsd, trader (null = none), buy }. amountUsd is the
 * change in the swap's USD (new minus old, a NULL counting as nothing) and
 * priceUsd the USD price to fold into its candles (null: none). Mirrors the
 * three live rollups (see the header). `fineFromTs` is the earliest fine
 * bucket still kept. Every list comes back sorted by its key, so concurrent
 * writers lock shared rows in one order.
 */
export function foldRollups(rows, fineFromTs) {
  const hourly = new Map();
  const traders = new Map();
  const candles = new Map();
  const fineSkipped = new Set();
  for (const r of rows) {
    const pair = r.pair.toLowerCase();
    // VolumeRollupService: volumeUsd = swap.amountUsd ?? 0.
    const usd = r.amountUsd ?? 0;
    const hour = r.ts - (r.ts % 3600);
    const hk = `${pair}|${hour}`;
    const h = hourly.get(hk);
    if (h) h.delta += usd;
    else hourly.set(hk, { pair, hour, delta: usd });

    // TraderRollupService: a finite amountUsd, else 0, on the swap's side.
    if (r.trader !== null) {
      const tusd = Number.isFinite(r.amountUsd ?? Number.NaN) ? r.amountUsd : 0;
      const tk = `${pair}|${r.trader}`;
      const t = traders.get(tk) ?? { pair, trader: r.trader, buy: 0, sell: 0 };
      if (r.buy) t.buy += tusd;
      else t.sell += tusd;
      traders.set(tk, t);
    }

    // CandleRollupService: USD only, never at or below 0.
    const price = r.priceUsd;
    if (price === null || price === undefined || !Number.isFinite(price) || price <= 0) continue;
    const volume = r.amountUsd ?? 0;
    for (const intervalSec of PERSISTED_CANDLE_INTERVALS) {
      const time = r.ts - (r.ts % intervalSec);
      const key = `${pair}|${intervalSec}|${time}`;
      if (FINE_INTERVALS.has(intervalSec) && time < fineFromTs) {
        fineSkipped.add(key);
        continue;
      }
      const cur = candles.get(key);
      if (!cur) {
        candles.set(key, {
          pair,
          intervalSec,
          time,
          open: price,
          high: price,
          low: price,
          close: price,
          volume,
          openBlock: r.block,
          openLogIndex: r.logIndex,
          closeBlock: r.block,
          closeLogIndex: r.logIndex,
        });
        continue;
      }
      cur.high = Math.max(cur.high, price);
      cur.low = Math.min(cur.low, price);
      cur.volume += volume;
      if (chainBefore(r, { block: cur.openBlock, logIndex: cur.openLogIndex })) {
        cur.open = price;
        cur.openBlock = r.block;
        cur.openLogIndex = r.logIndex;
      }
      if (chainBefore({ block: cur.closeBlock, logIndex: cur.closeLogIndex }, r)) {
        cur.close = price;
        cur.closeBlock = r.block;
        cur.closeLogIndex = r.logIndex;
      }
    }
  }
  const byKey = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  return {
    hourly: [...hourly.values()].sort((a, b) => byKey(a.pair, b.pair) || a.hour - b.hour),
    traders: [...traders.values()].sort((a, b) => byKey(a.pair, b.pair) || byKey(a.trader, b.trader)),
    candles: [...candles.values()].sort(
      (a, b) => byKey(a.pair, b.pair) || a.intervalSec - b.intervalSec || a.time - b.time,
    ),
    fineSkipped: fineSkipped.size,
  };
}

/** The earliest fine bucket start still kept, for a --fine-candle-days (0 = CandlePruner disabled). */
export function fineFromTsAt(nowSec, fineCandleDays) {
  if (fineCandleDays <= 0) return Number.NEGATIVE_INFINITY;
  return nowSec - fineCandleDays * 86_400 + FINE_RETENTION_MARGIN_SEC;
}

/** fineFromTsAt for the clock now: CandlePruner prunes hourly, so the cut moves while a run is held. */
function fineFromNow(deps) {
  return fineFromTsAt(Math.floor(deps.now().getTime() / 1000), deps.opts.fineCandleDays);
}

/** Does an ingest gap ({ from, to }) lie less than GAP_GUARD_BLOCKS below `block`? */
export function nearIngestGap(block, gaps) {
  return gaps.some((g) => g.from <= block - 1 && g.to >= block - GAP_GUARD_BLOCKS);
}

/** The UTC day of a unix-second ts, YYYY-MM-DD. */
export function utcDay(ts) {
  return new Date(ts * 1000).toISOString().slice(0, 10);
}

export class UsageError extends Error {}

const FLAGS_WITH_VALUES = new Set([
  "--from-block",
  "--to-block",
  "--batch-blocks",
  "--tx-rows",
  "--pause-ms",
  "--reference-pool",
  "--fine-candle-days",
  "--statement-timeout-ms",
  "--journal",
  "--undo",
]);

/** Parse argv (without node and the script). Throws UsageError; never touches the environment. */
export function parseArgs(argv) {
  const opts = {
    ...DEFAULTS,
    write: false,
    fromBlock: null,
    toBlock: null,
    journal: null,
    undo: null,
    help: false,
  };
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
      if (arg === "--journal" || arg === "--undo") {
        if (value.trim() === "") throw new UsageError(`${arg} needs a file path`);
        if (arg === "--journal") opts.journal = value;
        else opts.undo = value;
        continue;
      }
      if (!/^\d+$/.test(value)) throw new UsageError(`${arg} must be a non-negative integer`);
      const n = Number(value);
      if (!Number.isSafeInteger(n)) throw new UsageError(`${arg} is out of range`);
      if (arg === "--from-block") opts.fromBlock = n;
      else if (arg === "--to-block") opts.toBlock = n;
      else if (arg === "--batch-blocks") {
        if (n < 1 || n > 1_000_000) throw new UsageError("--batch-blocks must be 1..1000000");
        opts.batchBlocks = n;
      } else if (arg === "--tx-rows") {
        if (n < MIN_TX_ROWS || n > MAX_TX_ROWS) throw new UsageError(`--tx-rows must be ${MIN_TX_ROWS}..${MAX_TX_ROWS}`);
        opts.txRows = n;
      } else if (arg === "--pause-ms") opts.pauseMs = n;
      else if (arg === "--fine-candle-days") opts.fineCandleDays = n;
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
  if (opts.undo !== null && opts.journal !== null) throw new UsageError("--undo reads a journal; --journal does not apply");
  if (opts.undo !== null && (opts.fromBlock !== null || opts.toBlock !== null)) {
    throw new UsageError("--undo walks its whole journal; --from-block and --to-block do not apply");
  }
  return opts;
}

/**
 * The undo journal: one line per changed swap. The swap's id is
 * `${block}-${log_index}` (SwapIndexer), which also keys its swap_archive
 * twin with the pair; ts places it in its buckets. Old values are what the
 * row held (always NULL here), new ones what the run wrote. Numbers are
 * written in JavaScript's shortest round-trip form, so each reads back as the
 * exact double.
 */
export const JOURNAL_HEADER = "id,pair,ts,old_amount_usd,old_price_usd,new_amount_usd,new_price_usd";

export function journalLine(row, next) {
  const v = (x) => (x === null || x === undefined ? "" : String(x));
  return `${row.id},${row.pair},${row.ts},${v(row.amountUsd)},${v(row.priceUsd)},${v(next.amountUsd)},${v(next.priceUsd)}`;
}

/** One journal line back, or a UsageError naming what is wrong with it. */
export function parseJournalLine(line) {
  const parts = line.split(",");
  if (parts.length !== 7) throw new UsageError(`expected 7 fields, found ${parts.length}`);
  const [id, pair, ts, oldUsd, oldPrice, newUsd, newPrice] = parts;
  const m = /^(\d+)-(\d+)$/.exec(id);
  if (!m) throw new UsageError(`bad swap id ${id}`);
  if (!/^0x[0-9a-f]{40}$/.test(pair)) throw new UsageError(`bad pair ${pair}`);
  if (!/^\d+$/.test(ts)) throw new UsageError(`bad ts ${ts}`);
  const num = (field, name) => {
    if (field === "") return null;
    const n = Number(field);
    if (!Number.isFinite(n)) throw new UsageError(`bad ${name} ${field}`);
    return n;
  };
  return {
    id,
    block: Number(m[1]),
    logIndex: Number(m[2]),
    pair,
    ts: Number(ts),
    oldAmountUsd: num(oldUsd, "old_amount_usd"),
    oldPriceUsd: num(oldPrice, "old_price_usd"),
    newAmountUsd: num(newUsd, "new_amount_usd"),
    newPriceUsd: num(newPrice, "new_price_usd"),
  };
}

/**
 * Append `text` to the undo journal open at `fd`, all of it, and flush it to
 * disk, or throw (review b2r2l1-2). fs.writeSync returns the bytes it stored
 * and may store fewer without throwing: once part of a buffer is on disk,
 * libuv's write loop (uv__fs_write_all) returns that count and drops the error
 * that stopped it, such as ENOSPC from a disk that filled mid-append. So the
 * rest is written until none is left, as fs.writeFileSync does: a disk still
 * full then throws on the next write, and a write that stores nothing throws
 * here. A slice is applied only once all of its lines are on disk. `io` is
 * node:fs, or a test's fake.
 */
export function appendToJournal(fd, text, io = { writeSync, fsyncSync }) {
  const bytes = Buffer.from(text, "utf8");
  for (let done = 0; done < bytes.length; ) {
    const n = io.writeSync(fd, bytes, done, bytes.length - done);
    if (!Number.isSafeInteger(n) || n <= 0) {
      throw new Error(`the undo journal stored ${done} of ${bytes.length} bytes, then nothing`);
    }
    done += n;
  }
  io.fsyncSync(fd);
}

/** The forward run's `journal`: each slice's lines appended to the journal at `fd`, whole and on disk. */
export function journalWriter(fd, io) {
  return async (lines) => appendToJournal(fd, `${lines.join("\n")}\n`, io);
}

// ----------------------------------- SQL ------------------------------------

export class RefusedError extends Error {}
export class AbortError extends Error {}

/** The reference pool check, and the store's top block. */
const SQL_POOL = "SELECT version, token0, token1 FROM pairs WHERE address = $1";
const SQL_TOP = "SELECT max(block) AS hi FROM swaps";
/** The store floor: the earliest swap still stored, of any pair (idx_swaps_ts). */
const SQL_FLOOR = "SELECT min(ts) AS floor FROM swaps";
/** The live tail's newest swap, of any pair (idx_swaps_ts, backward): LIVE CANDLES. */
const SQL_NEWEST = "SELECT max(ts) AS newest FROM swaps";
/** The server's WAL position, for the WAL a run's span wrote (every session's, not only this one's). */
const SQL_WAL_LSN = "SELECT pg_current_wal_lsn()::text AS lsn";
/** The lowest block holding the first stored swap at or after a ts (two idx_swaps_ts probes). */
const SQL_FIRST_BLOCK_AT = "SELECT min(block) AS block FROM swaps WHERE ts = (SELECT min(ts) FROM swaps WHERE ts >= $1)";

/** One batch's targets: swaps of pools with WETH on one side, stored without USD (idx_swaps_block). */
const SQL_TARGETS = `SELECT s.id, s.pair, s.block, s.ts, s.tx_hash, s.log_index, s.sender, s.recipient,
       s.amount0_out, s.amount1_out, s.price, s.price_usd, s.amount_native, p.token0, p.token1, p.version
  FROM swaps s
  JOIN pairs p ON p.address = s.pair
 WHERE s.block >= $1 AND s.block <= $2
   AND s.amount_usd IS NULL
   AND (p.token0 = $3 OR p.token1 = $3)`;

/** Ranges still owed to GapReplayer (pending or parked) that reach into a batch's guard band. */
const SQL_GAPS = "SELECT from_block, to_block FROM ingest_gaps WHERE to_block >= $1 AND from_block <= $2";

/**
 * PgSwapRepository.priceTrail, with block and log_index for the sort in
 * orderTrail: the latest qualifying rows below the span, then the span.
 */
const SQL_TRAIL = `(SELECT ts, block, log_index, price, 0 AS leg FROM swaps
   WHERE pair = $1 AND ts >= $2 AND ts < $3 AND price > 0 AND amount_native >= $5
   ORDER BY ts DESC, block DESC, log_index DESC LIMIT $6)
 UNION ALL
 (SELECT ts, block, log_index, price, 1 AS leg FROM swaps
   WHERE pair = $1 AND ts >= $3 AND ts <= $4 AND price > 0 AND amount_native >= $5
   ORDER BY ts ASC, block ASC, log_index ASC LIMIT $7)`;

/** Compare-and-set on everything the value was computed from. */
const SQL_UPDATE_SWAPS = `UPDATE swaps AS s
   SET amount_usd = v.amount_usd, price_usd = v.price_usd
  FROM unnest($1::text[], $2::float8[], $3::float8[], $4::float8[], $5::float8[])
       AS v(id, amount_usd, price_usd, amount_native, price)
 WHERE s.id = v.id
   AND s.amount_usd IS NULL AND s.price_usd IS NULL
   AND s.amount_native = v.amount_native
   AND s.price IS NOT DISTINCT FROM v.price
RETURNING s.id`;

/** The archive twins of the swaps just changed: same key, same WETH leg, still without USD. */
const SQL_UPDATE_ARCHIVE = `UPDATE swap_archive AS a
   SET amount_usd = v.amount_usd, price_usd = v.price_usd
  FROM unnest($1::text[], $2::int[], $3::bigint[], $4::text[], $5::float8[], $6::float8[], $7::float8[])
       AS v(tx_hash, log_index, block, pair, amount_usd, price_usd, amount_native)
 WHERE a.tx_hash = v.tx_hash AND a.log_index = v.log_index
   AND a.block = v.block AND a.pair = v.pair
   AND a.amount_usd IS NULL AND a.price_usd IS NULL
   AND a.amount_native IS NOT DISTINCT FROM v.amount_native
RETURNING a.block`;

/** pair_hourly: volume_usd moves by each hour's delta; a pruned hour is not recreated. */
const SQL_UPDATE_HOURLY = `UPDATE pair_hourly AS h
   SET volume_usd = h.volume_usd + v.delta
  FROM unnest($1::text[], $2::bigint[], $3::float8[]) AS v(pair, hour, delta)
 WHERE h.pair = v.pair AND h.hour = v.hour
RETURNING h.pair`;

/** pair_trader_stats: each side's USD moves by its delta; counts were taken at ingest. */
const SQL_UPDATE_TRADERS = `UPDATE pair_trader_stats AS t
   SET buy_volume_usd = t.buy_volume_usd + v.buy,
       sell_volume_usd = t.sell_volume_usd + v.sell
  FROM unnest($1::text[], $2::text[], $3::float8[], $4::float8[]) AS v(pair, trader, buy, sell)
 WHERE t.pair = v.pair AND t.trader = v.trader
RETURNING t.pair`;

/** PgCandleRepository.touchMany's guards, verbatim. */
const OPEN_EARLIER = `(candles.open_block IS NULL
             OR EXCLUDED.open_block < candles.open_block
             OR (EXCLUDED.open_block = candles.open_block
                 AND EXCLUDED.open_log_index < candles.open_log_index))`;
const CLOSE_LATER = `(candles.close_block IS NULL
             OR EXCLUDED.close_block > candles.close_block
             OR (EXCLUDED.close_block = candles.close_block
                 AND EXCLUDED.close_log_index > candles.close_log_index))`;

/** PgCandleRepository.touchMany, fed from arrays: one upsert per folded bucket. */
const SQL_UPSERT_CANDLES = `INSERT INTO candles (pair, interval_sec, time, open, high, low, close, volume,
                     open_block, open_log_index, close_block, close_log_index)
SELECT * FROM unnest($1::text[], $2::int[], $3::bigint[], $4::float8[], $5::float8[], $6::float8[],
                     $7::float8[], $8::float8[], $9::bigint[], $10::int[], $11::bigint[], $12::int[])
ON CONFLICT (pair, interval_sec, time) DO UPDATE SET
  open = CASE WHEN ${OPEN_EARLIER} THEN EXCLUDED.open ELSE candles.open END,
  open_block = CASE WHEN ${OPEN_EARLIER} THEN EXCLUDED.open_block ELSE candles.open_block END,
  open_log_index = CASE WHEN ${OPEN_EARLIER} THEN EXCLUDED.open_log_index ELSE candles.open_log_index END,
  high = GREATEST(candles.high, EXCLUDED.high),
  low = LEAST(candles.low, EXCLUDED.low),
  close = CASE WHEN ${CLOSE_LATER} THEN EXCLUDED.close ELSE candles.close END,
  close_block = CASE WHEN ${CLOSE_LATER} THEN EXCLUDED.close_block ELSE candles.close_block END,
  close_log_index = CASE WHEN ${CLOSE_LATER} THEN EXCLUDED.close_log_index ELSE candles.close_log_index END,
  volume = candles.volume + EXCLUDED.volume`;

/** Undo: a swap still holding the journaled new values gets its old ones back. */
const SQL_UNDO_SWAPS = `UPDATE swaps AS s
   SET amount_usd = v.old_amount_usd, price_usd = v.old_price_usd
  FROM unnest($1::text[], $2::text[], $3::float8[], $4::float8[], $5::float8[], $6::float8[])
       AS v(id, pair, new_amount_usd, new_price_usd, old_amount_usd, old_price_usd),
       pairs AS p
 WHERE s.id = v.id AND s.pair = v.pair AND p.address = s.pair
   AND s.amount_usd IS NOT DISTINCT FROM v.new_amount_usd
   AND s.price_usd IS NOT DISTINCT FROM v.new_price_usd
RETURNING s.id, s.pair, s.block, s.log_index, s.ts, s.sender, s.recipient, s.amount0_out, s.amount1_out,
          p.token0, p.token1`;

/** Undo: the archive twin likewise, keyed by (block, log_index, pair) (idx_swap_archive_block_logi). */
const SQL_UNDO_ARCHIVE = `UPDATE swap_archive AS a
   SET amount_usd = v.old_amount_usd, price_usd = v.old_price_usd
  FROM unnest($1::bigint[], $2::int[], $3::text[], $4::float8[], $5::float8[], $6::float8[], $7::float8[])
       AS v(block, log_index, pair, new_amount_usd, new_price_usd, old_amount_usd, old_price_usd)
 WHERE a.block = v.block AND a.log_index = v.log_index AND a.pair = v.pair
   AND a.amount_usd IS NOT DISTINCT FROM v.new_amount_usd
   AND a.price_usd IS NOT DISTINCT FROM v.new_price_usd
RETURNING a.block`;

/** Undo, dry run: how many journaled swaps and archive rows still hold the new values. */
const SQL_UNDO_PROBE = `SELECT
  (SELECT count(*) FROM swaps s
     JOIN unnest($1::text[], $2::text[], $3::float8[], $4::float8[]) AS v(id, pair, new_amount_usd, new_price_usd)
       ON s.id = v.id AND s.pair = v.pair
    WHERE s.amount_usd IS NOT DISTINCT FROM v.new_amount_usd
      AND s.price_usd IS NOT DISTINCT FROM v.new_price_usd) AS swaps,
  (SELECT count(*) FROM swap_archive a
     JOIN unnest($5::bigint[], $6::int[], $2::text[], $3::float8[], $4::float8[])
          AS v(block, log_index, pair, new_amount_usd, new_price_usd)
       ON a.block = v.block AND a.log_index = v.log_index AND a.pair = v.pair
    WHERE a.amount_usd IS NOT DISTINCT FROM v.new_amount_usd
      AND a.price_usd IS NOT DISTINCT FROM v.new_price_usd) AS archive`;

/** The swaps a rebuilt bucket counts: PgSwapRepository.candles' USD-only rule, plus the rollup's price > 0. */
const PRICED = "s.price_usd > 0 AND s.price_usd < 'Infinity'::float8";

/**
 * Undo: each wanted (pair, bucket) of one interval rebuilt from `swaps` as an
 * authoritative replace, the shape PgSwapRepository.candles computes and
 * PgCandleRepository.upsertMany writes (open/close by (block, log_index),
 * USD volume, the guard positions seeded with the values they describe).
 */
const SQL_REBUILD_UPSERT = `WITH want AS (
  SELECT DISTINCT w.pair, w.time FROM unnest($1::text[], $2::bigint[]) AS w(pair, time)
), pts AS (
  SELECT w.pair, w.time, s.price_usd AS p, COALESCE(s.amount_usd, 0) AS vol, s.block, s.log_index,
         ROW_NUMBER() OVER (PARTITION BY w.pair, w.time ORDER BY s.block ASC, s.log_index ASC) AS rn_first,
         ROW_NUMBER() OVER (PARTITION BY w.pair, w.time ORDER BY s.block DESC, s.log_index DESC) AS rn_last
    FROM want w
    JOIN swaps s ON s.pair = w.pair AND s.ts >= w.time AND s.ts < w.time + $3::int
   WHERE ${PRICED}
)
INSERT INTO candles (pair, interval_sec, time, open, high, low, close, volume,
                     open_block, open_log_index, close_block, close_log_index)
SELECT pair, $3::int, time,
       MAX(CASE WHEN rn_first = 1 THEN p END), MAX(p), MIN(p), MAX(CASE WHEN rn_last = 1 THEN p END), SUM(vol),
       MAX(CASE WHEN rn_first = 1 THEN block END), MAX(CASE WHEN rn_first = 1 THEN log_index END),
       MAX(CASE WHEN rn_last = 1 THEN block END), MAX(CASE WHEN rn_last = 1 THEN log_index END)
  FROM pts GROUP BY pair, time
ON CONFLICT (pair, interval_sec, time) DO UPDATE SET
  open = EXCLUDED.open, high = EXCLUDED.high, low = EXCLUDED.low,
  close = EXCLUDED.close, volume = EXCLUDED.volume,
  open_block = EXCLUDED.open_block, open_log_index = EXCLUDED.open_log_index,
  close_block = EXCLUDED.close_block, close_log_index = EXCLUDED.close_log_index`;

/** Undo: a wanted bucket with no priced swap left is deleted (only the revalued swaps made it). */
const SQL_REBUILD_DELETE = `DELETE FROM candles c
 USING unnest($1::text[], $2::bigint[]) AS w(pair, time)
 WHERE c.pair = w.pair AND c.interval_sec = $3::int AND c.time = w.time
   AND NOT EXISTS (SELECT 1 FROM swaps s
                    WHERE s.pair = w.pair AND s.ts >= w.time AND s.ts < w.time + $3::int AND ${PRICED})`;

/** Every statement the script issues besides SET/BEGIN/COMMIT/ROLLBACK and the meta reads (tests route on these). */
export const SQL = Object.freeze({
  POOL: SQL_POOL,
  TOP: SQL_TOP,
  FLOOR: SQL_FLOOR,
  NEWEST: SQL_NEWEST,
  FIRST_BLOCK_AT: SQL_FIRST_BLOCK_AT,
  WAL_LSN: SQL_WAL_LSN,
  TARGETS: SQL_TARGETS,
  GAPS: SQL_GAPS,
  TRAIL: SQL_TRAIL,
  UPDATE_SWAPS: SQL_UPDATE_SWAPS,
  UPDATE_ARCHIVE: SQL_UPDATE_ARCHIVE,
  UPDATE_HOURLY: SQL_UPDATE_HOURLY,
  UPDATE_TRADERS: SQL_UPDATE_TRADERS,
  UPSERT_CANDLES: SQL_UPSERT_CANDLES,
  UNDO_SWAPS: SQL_UNDO_SWAPS,
  UNDO_ARCHIVE: SQL_UNDO_ARCHIVE,
  UNDO_PROBE: SQL_UNDO_PROBE,
  REBUILD_UPSERT: SQL_REBUILD_UPSERT,
  REBUILD_DELETE: SQL_REBUILD_DELETE,
});

// --------------------------------- the run ----------------------------------

function num(v) {
  return v === null || v === undefined ? null : Number(v);
}

async function readMetaNumber(db, table, key) {
  const { rows } = await db.query(`SELECT value FROM ${table} WHERE key = $1`, [key]);
  const v = rows[0] ? Number(rows[0].value) : Number.NaN;
  return Number.isFinite(v) ? v : null;
}

function newGateState() {
  return {
    dex: new StickyGate(DEX_LAG_YIELD_BLOCKS, DEX_LAG_RESUME_BLOCKS),
    explorer: new StickyGate(EXPLORER_LAG_YIELD_BLOCKS, EXPLORER_LAG_RESUME_BLOCKS),
    held: false,
    probedAt: null,
    failures: 0,
  };
}

/**
 * Hold until both lag gates release (or the dump window opens). Fails closed:
 * an unmeasurable lag holds, GATE_MAX_FAILURES of them in a row abort.
 * @returns {Promise<"go" | "window">}
 */
async function waitForGates(deps, state) {
  const { opts, log } = deps;
  for (;;) {
    if (inDumpWindow(deps.now())) return "window";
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
    await deps.sleep(opts.gateSleepMs);
  }
}

/**
 * Session settings: bounded statements and lock waits, exact floats, no JIT
 * (the batch read crosses its cost threshold, and compiling it each batch
 * only spends CPU), and read-only for a dry run.
 */
async function prepareSessions(deps, appName) {
  const { opts } = deps;
  const sessionSql = [
    `SET statement_timeout = ${Math.floor(opts.statementTimeoutMs)}`,
    "SET lock_timeout = '10s'",
    "SET extra_float_digits = 3",
    "SET jit = off",
    `SET application_name = '${appName}'`,
  ];
  if (!opts.write) sessionSql.push("SET default_transaction_read_only = on");
  const conns = deps.dex === deps.explorer ? [deps.dex] : [deps.dex, deps.explorer];
  for (const db of conns) for (const sql of sessionSql) await db.query(sql);
}

/**
 * Run `fn` in one transaction on `db`. A deadlock, serialization failure or
 * lock timeout (Postgres aborts the transaction) is retried, since every
 * write in it is a compare-and-set; anything else rolls back and rethrows.
 */
async function inTransaction(deps, db, fn) {
  for (let attempt = 1; ; attempt++) {
    await db.query("BEGIN");
    try {
      const out = await fn();
      await db.query("COMMIT");
      return out;
    } catch (err) {
      await db.query("ROLLBACK").catch(() => {});
      const code = err && typeof err === "object" ? err.code : undefined;
      if (attempt < TX_MAX_ATTEMPTS && RETRYABLE_SQLSTATES.has(code)) {
        deps.log(`  transaction aborted (${code}), retrying (${attempt}/${TX_MAX_ATTEMPTS - 1})`);
        await deps.sleep(1_000 * attempt);
        continue;
      }
      throw err;
    }
  }
}

/** A pg_lsn ("16/B374D848") as a byte position, or null. */
export function lsnToBigInt(lsn) {
  const m = /^([0-9A-Fa-f]+)\/([0-9A-Fa-f]+)$/.exec(String(lsn ?? ""));
  return m ? (BigInt(`0x${m[1]}`) << 32n) + BigInt(`0x${m[2]}`) : null;
}

async function walLsn(deps) {
  try {
    const { rows } = await deps.dex.query(SQL_WAL_LSN);
    return lsnToBigInt(rows[0]?.lsn);
  } catch {
    return null; // only a report: never a reason to stop
  }
}

/**
 * Run `body(summary)` and record how long it took and how much WAL the server
 * wrote meanwhile (every session's: the box writes ~3.6 MB/s on its own, as
 * measured 2026-10-08), so a bounded pilot run can be extrapolated.
 */
async function measured(deps, summary, body) {
  const startMs = deps.now().getTime();
  const lsn0 = await walLsn(deps);
  await body(summary);
  summary.elapsedMs = deps.now().getTime() - startMs;
  const lsn1 = await walLsn(deps);
  summary.walBytes = lsn0 === null || lsn1 === null ? null : Number(lsn1 - lsn0);
  return summary;
}

function emptyDay() {
  return { rated: 0, norate: 0, nonative: 0, inconsistent: 0, deferred: 0, usd: 0, withheld: 0 };
}

function emptySummary(opts) {
  return {
    mode: opts.write ? "WRITE" : "DRY-RUN",
    fromBlock: null,
    toBlock: null,
    stoppedAtBlock: null,
    /** "window" (exit 3) or "floor" (exit 5) when the run stopped early. */
    stopReason: null,
    batches: 0,
    targets: 0,
    actions: { rated: 0, norate: 0, nonative: 0, inconsistent: 0, deferred: 0 },
    /** Rated rows that also get a price_usd (their stored price is set and was checked at the trade). */
    pricedRows: 0,
    /** Rated rows with a stored price that get no price_usd: it was checked against a later pool (PRICE BASIS). */
    priceWithheld: 0,
    /** Sum of the planned amount_usd. */
    plannedUsd: 0,
    written: { swaps: 0, archive: 0 },
    casSkipped: { swaps: 0, archive: 0 },
    rollups: {
      hourlyKeys: 0,
      hourlyMatched: 0,
      traderKeys: 0,
      traderMatched: 0,
      tradersWithoutAddress: 0,
      candleKeys: 0,
      fineSkipped: 0,
    },
    ratesUsed: { min: null, max: null },
    /** The latest store floor read (unix seconds), null before any batch or with no swaps. */
    storeFloorTs: null,
    /** LIVE CANDLES: targets after this ts were deferred; null when nothing was in range or no swap is stored. */
    liveCutTs: null,
    byDay: new Map(),
    elapsedMs: null,
    /** WAL the server wrote during the run, every session's; null when unreadable. */
    walBytes: null,
  };
}

function widen(range, v) {
  range.min = range.min === null ? v : Math.min(range.min, v);
  range.max = range.max === null ? v : Math.max(range.max, v);
}

/** The pool must pair WETH with USDG, or every rate would be wrong. */
async function checkReferencePool(deps) {
  const { opts } = deps;
  const weth = String(opts.weth ?? "").toLowerCase();
  const { rows } = await deps.dex.query(SQL_POOL, [opts.referencePool]);
  const pool = rows[0];
  const sides = pool ? [String(pool.token0).toLowerCase(), String(pool.token1).toLowerCase()].sort() : [];
  if (!/^0x[0-9a-f]{40}$/.test(weth) || sides.length !== 2 || sides.join() !== [weth, USDG].sort().join()) {
    throw new RefusedError(`reference pool ${opts.referencePool} does not pair WETH with USDG in pairs`);
  }
  return weth;
}

/**
 * The first block whose swaps' rates need no reference trade within
 * FLOOR_MARGIN_SEC of `floor`, with SAFE_START_SLACK_SEC to spare: where a run
 * without --from-block starts, and the --from-block a floor stop prints.
 */
async function safeBlockAbove(deps, floor) {
  const { rows } = await deps.dex.query(SQL_FIRST_BLOCK_AT, [
    floor + RATE_MAX_AGE_SEC + FLOOR_MARGIN_SEC + SAFE_START_SLACK_SEC,
  ]);
  return num(rows[0]?.block);
}

/**
 * Where the live tail is (LIVE CANDLES): the newest stored swap's ts, never
 * later than the clock, so one row stored with a future ts cannot open the
 * live tail's buckets. Null with no swap stored.
 */
async function liveTailTs(deps) {
  const { rows } = await deps.dex.query(SQL_NEWEST);
  const newest = num(rows[0]?.newest);
  return newest === null ? null : Math.min(newest, Math.floor(deps.now().getTime() / 1000));
}

function isoOf(ts) {
  return new Date(ts * 1000).toISOString();
}

function toTarget(r) {
  return {
    id: String(r.id),
    pair: String(r.pair).toLowerCase(),
    block: Number(r.block),
    ts: Number(r.ts),
    txHash: String(r.tx_hash),
    logIndex: Number(r.log_index),
    sender: String(r.sender ?? ""),
    recipient: String(r.recipient ?? ""),
    amount0Out: String(r.amount0_out ?? "0"),
    amount1Out: String(r.amount1_out ?? "0"),
    price: num(r.price),
    priceUsd: num(r.price_usd),
    amountUsd: null,
    amountNative: num(r.amount_native),
    token0: String(r.token0).toLowerCase(),
    token1: String(r.token1).toLowerCase(),
    version: String(r.version ?? "").toLowerCase(),
  };
}

/** A change as foldRollups takes it. */
function rollupInput(c, weth) {
  return {
    pair: c.row.pair,
    block: c.row.block,
    logIndex: c.row.logIndex,
    ts: c.row.ts,
    amountUsd: c.amountUsd,
    priceUsd: c.priceUsd,
    trader: traderOf(c.row),
    buy: isBuy(c.row, weth),
  };
}

/** Apply one slice of changes (one transaction's worth): the swaps, their archive twins and the rollups. */
async function applySlice(deps, slice, ctx) {
  const db = deps.dex;
  const { rows: updated } = await db.query(SQL_UPDATE_SWAPS, [
    slice.map((c) => c.row.id),
    slice.map((c) => c.amountUsd),
    slice.map((c) => c.priceUsd),
    slice.map((c) => c.row.amountNative),
    slice.map((c) => c.row.price),
  ]);
  const done = new Set(updated.map((r) => String(r.id)));
  const applied = slice.filter((c) => done.has(c.row.id));
  const out = { swaps: applied.length, archive: 0, hourlyMatched: 0, traderMatched: 0, folded: null };
  if (applied.length === 0) return out;

  const archive = await db.query(SQL_UPDATE_ARCHIVE, [
    applied.map((c) => c.row.txHash),
    applied.map((c) => c.row.logIndex),
    applied.map((c) => c.row.block),
    applied.map((c) => c.row.pair),
    applied.map((c) => c.amountUsd),
    applied.map((c) => c.priceUsd),
    applied.map((c) => c.row.amountNative),
  ]);
  out.archive = archive.rowCount ?? 0;

  // Exactly once: folded from the rows this transaction changed, nothing else.
  const folded = foldRollups(
    applied.map((c) => rollupInput(c, ctx.weth)),
    ctx.fineFromTs,
  );
  out.folded = folded;
  if (folded.hourly.length > 0) {
    const res = await db.query(SQL_UPDATE_HOURLY, [
      folded.hourly.map((h) => h.pair),
      folded.hourly.map((h) => h.hour),
      folded.hourly.map((h) => h.delta),
    ]);
    out.hourlyMatched = res.rowCount ?? 0;
  }
  if (folded.traders.length > 0) {
    const res = await db.query(SQL_UPDATE_TRADERS, [
      folded.traders.map((t) => t.pair),
      folded.traders.map((t) => t.trader),
      folded.traders.map((t) => t.buy),
      folded.traders.map((t) => t.sell),
    ]);
    out.traderMatched = res.rowCount ?? 0;
  }
  if (folded.candles.length > 0) {
    const c = folded.candles;
    await db.query(SQL_UPSERT_CANDLES, [
      c.map((d) => d.pair),
      c.map((d) => d.intervalSec),
      c.map((d) => d.time),
      c.map((d) => d.open),
      c.map((d) => d.high),
      c.map((d) => d.low),
      c.map((d) => d.close),
      c.map((d) => d.volume),
      c.map((d) => d.openBlock),
      c.map((d) => d.openLogIndex),
      c.map((d) => d.closeBlock),
      c.map((d) => d.closeLogIndex),
    ]);
  }
  return out;
}

function stop(summary, deps, a, to, reason, resumeBlock) {
  const { opts, log } = deps;
  summary.stoppedAtBlock = resumeBlock;
  summary.stopReason = reason;
  const toFlag = opts.toBlock !== null ? ` --to-block ${to}` : "";
  if (reason === "window") {
    log(`stopping at the dump window: rerun with --from-block ${resumeBlock}${toFlag}`);
  } else {
    const floor = summary.storeFloorTs === null ? "none" : new Date(summary.storeFloorTs * 1000).toISOString();
    log(
      `stopping at the store floor (${floor}): the swaps pruner has reached the batch from block ${a}, and the ` +
        `swaps below block ${resumeBlock ?? "(none left)"} may have lost reference trades their rates need; ` +
        `rerun with --from-block ${resumeBlock ?? "N"}${toFlag}`,
    );
  }
  return summary;
}

/**
 * The whole forward run against injected collaborators (the CLI passes pg
 * clients, a JSON-RPC head and the undo journal; tests pass fakes).
 * `deps.journal(lines)` must have the lines durably appended when it
 * resolves; a write run without it refuses. Throws RefusedError or
 * AbortError; returns the summary, with stoppedAtBlock set when the dump
 * window or the store floor ended it.
 */
export async function run(deps) {
  const { opts } = deps;
  if (inDumpWindow(deps.now())) {
    throw new RefusedError("inside the 00:30-05:45 UTC dump window: not starting");
  }
  if (opts.write && typeof deps.journal !== "function") {
    throw new RefusedError("a write run needs its undo journal");
  }
  await prepareSessions(deps, "revalue-null-usd");
  const weth = await checkReferencePool(deps);
  return measured(deps, emptySummary(opts), (summary) => forwardRun(deps, weth, summary));
}

/** The batches of a forward run, from its range to its end or its stop; fills `summary`. */
async function forwardRun(deps, weth, summary) {
  const { opts, log } = deps;
  let from = opts.fromBlock;
  let to = opts.toBlock;
  if (to === null) {
    // Below the blocks the live tail may still be committing.
    const { rows } = await deps.dex.query(SQL_TOP);
    const hi = num(rows[0]?.hi);
    const watermark = await readMetaNumber(deps.dex, "dex_meta", META_DEX_LAST_BLOCK);
    if (watermark === null) throw new RefusedError(`dex_meta ${META_DEX_LAST_BLOCK} missing`);
    to = hi === null ? null : Math.min(hi, watermark - HIGH_MARGIN_BLOCKS);
  }
  if (from === null) {
    const { rows: floorRows } = await deps.dex.query(SQL_FLOOR);
    const floor = num(floorRows[0]?.floor);
    summary.storeFloorTs = floor;
    from = floor === null ? null : await safeBlockAbove(deps, floor);
    if (from !== null) {
      log(
        `starting at block ${from}: swaps below it need reference trades within ` +
          `${FLOOR_MARGIN_SEC / 3600} h of the store floor (${new Date(floor * 1000).toISOString()})`,
      );
    }
  }
  summary.fromBlock = from;
  summary.toBlock = to;
  if (from === null || to === null || to < from) {
    log("swaps holds nothing in range: nothing to do");
    return summary;
  }
  // LIVE CANDLES: taken once, as the live tail only moves on (review b2r3l1-1).
  const liveTs = await liveTailTs(deps);
  const liveCut = liveTs === null ? Number.NEGATIVE_INFINITY : liveTs - LIVE_CUT_SEC;
  summary.liveCutTs = liveTs === null ? null : liveCut;
  log(
    `${summary.mode}: WETH-pool swaps without USD over blocks [${from}, ${to}], batch ${opts.batchBlocks} blocks, ` +
      `${opts.txRows} swaps per transaction, reference pool ${opts.referencePool}`,
  );
  if (liveTs !== null) {
    log(
      `  swaps after ${isoOf(liveCut)} are deferred: the live tail's newest swap is at ${isoOf(liveTs)}, ` +
        "and it may still write their candles (LIVE CANDLES)",
    );
  }

  const gates = newGateState();

  for (let a = from; a <= to; a += opts.batchBlocks) {
    const b = Math.min(to, a + opts.batchBlocks - 1);
    if ((await waitForGates(deps, gates)) === "window") return stop(summary, deps, a, to, "window", a);
    summary.batches += 1;
    const { rows: raw } = await deps.dex.query(SQL_TARGETS, [a, b, weth]);
    if (raw.length === 0) {
      if (opts.pauseMs > 0 && b < to) await deps.sleep(opts.pauseMs);
      continue;
    }
    const rows = raw.map(toTarget);

    const { rows: gapRows } = await deps.dex.query(SQL_GAPS, [a - GAP_GUARD_BLOCKS, b]);
    const gaps = gapRows.map((g) => ({ from: Number(g.from_block), to: Number(g.to_block) }));
    // Set aside first; nothing is counted until the batch has passed the store floor.
    const setAside = [];
    const valued = [];
    for (const row of rows) {
      if (row.priceUsd !== null) setAside.push([row, "inconsistent"]);
      else if (row.ts > liveCut || nearIngestGap(row.block, gaps)) setAside.push([row, "deferred"]);
      else valued.push(row);
    }

    let rates = new Map();
    if (valued.length > 0) {
      const wanted = [...new Set(valued.map((r) => r.ts))].sort((x, y) => x - y);
      const fromTs = wanted[0];
      const toTs = wanted[wanted.length - 1];
      const { rows: trailRows } = await deps.dex.query(SQL_TRAIL, [
        opts.referencePool,
        fromTs - RATE_MAX_AGE_SEC,
        fromTs,
        toTs,
        RATE_MIN_NATIVE,
        RATE_SAMPLE,
        TRAIL_LIMIT,
      ]);
      rates = ratesFromTrail(orderTrail(trailRows), wanted);
    }
    // After the rates: a prune in between only raises the floor, which trusts less.
    const { rows: floorRows } = await deps.dex.query(SQL_FLOOR);
    const floor = num(floorRows[0]?.floor);
    summary.storeFloorTs = floor;
    const minTs = rows.reduce((m, r) => Math.min(m, r.ts), Number.POSITIVE_INFINITY);
    if (floor === null || minTs - RATE_MAX_AGE_SEC < floor + FLOOR_MARGIN_SEC) {
      // Nothing of this batch is counted: a rerun starts at or above it.
      return stop(summary, deps, a, to, "floor", floor === null ? null : await safeBlockAbove(deps, floor));
    }

    const tally = { rated: 0, norate: 0, nonative: 0, inconsistent: 0, deferred: 0 };
    const note = (row, action, usd = 0) => {
      tally[action] += 1;
      const day = utcDay(row.ts);
      const d = summary.byDay.get(day) ?? emptyDay();
      d[action] += 1;
      d.usd += usd;
      summary.byDay.set(day, d);
    };
    for (const [row, action] of setAside) note(row, action);
    const changes = [];
    for (const row of valued) {
      const rate = rates.get(row.ts) ?? null;
      const d = decideRow(row, rate);
      if (d.action !== "rated") {
        note(row, d.action);
        continue;
      }
      note(row, "rated", d.amountUsd);
      widen(summary.ratesUsed, rate);
      summary.plannedUsd += d.amountUsd;
      if (d.priceUsd !== null) summary.pricedRows += 1;
      else if (row.price !== null) {
        summary.priceWithheld += 1;
        summary.byDay.get(utcDay(row.ts)).withheld += 1;
      }
      changes.push({ row, amountUsd: d.amountUsd, priceUsd: d.priceUsd });
    }
    summary.targets += rows.length;
    for (const k of Object.keys(tally)) summary.actions[k] += tally[k];

    // One pair's swaps in as few transactions as possible: its buckets are written once each.
    changes.sort(
      (x, y) => (x.row.pair < y.row.pair ? -1 : x.row.pair > y.row.pair ? 1 : 0) || x.row.block - y.row.block ||
        x.row.logIndex - y.row.logIndex,
    );
    summary.rollups.tradersWithoutAddress += changes.filter((c) => traderOf(c.row) === null).length;
    const addFolded = (folded) => {
      summary.rollups.hourlyKeys += folded.hourly.length;
      summary.rollups.traderKeys += folded.traders.length;
      summary.rollups.candleKeys += folded.candles.length;
      summary.rollups.fineSkipped += folded.fineSkipped;
    };
    let written = 0;
    let archived = 0;
    for (let i = 0; i < changes.length; i += opts.txRows) {
      const slice = changes.slice(i, i + opts.txRows);
      if (!opts.write) {
        // The plan folds the slices the write would, so it counts the writes the write would make.
        addFolded(foldRollups(slice.map((c) => rollupInput(c, weth)), fineFromNow(deps)));
        continue;
      }
      if (i > 0 && (await waitForGates(deps, gates)) === "window") {
        summary.written.swaps += written;
        summary.written.archive += archived;
        return stop(summary, deps, a, to, "window", a);
      }
      // Journal first: a change is never applied before its old value is on disk.
      await deps.journal(slice.map((c) => journalLine(c.row, c)));
      // The fine retention as it is at this transaction, after any hold (review b2r1l1-2).
      const res = await inTransaction(deps, deps.dex, () => applySlice(deps, slice, { weth, fineFromTs: fineFromNow(deps) }));
      written += res.swaps;
      archived += res.archive;
      summary.casSkipped.swaps += slice.length - res.swaps;
      summary.casSkipped.archive += res.swaps - res.archive;
      if (res.folded) addFolded(res.folded);
      summary.rollups.hourlyMatched += res.hourlyMatched;
      summary.rollups.traderMatched += res.traderMatched;
    }
    summary.written.swaps += written;
    summary.written.archive += archived;
    log(
      `[${a}-${b}] targets=${rows.length} rated=${tally.rated} norate=${tally.norate} deferred=${tally.deferred}` +
        (tally.nonative > 0 ? ` nonative=${tally.nonative}` : "") +
        (tally.inconsistent > 0 ? ` inconsistent=${tally.inconsistent}` : "") +
        (opts.write ? ` written=${written} archive=${archived}` : ""),
    );
    if (opts.pauseMs > 0 && b < to) await deps.sleep(opts.pauseMs);
  }
  return summary;
}

// ---------------------------------- undo ------------------------------------

function emptyUndoSummary(opts) {
  return {
    mode: opts.write ? "WRITE" : "DRY-RUN",
    lines: 0,
    chunks: 0,
    stopped: false,
    /** Dry run: journaled rows still holding the new values. Write: rows given their old values back. */
    swaps: 0,
    archive: 0,
    hourlyMatched: 0,
    traderMatched: 0,
    /** Candle buckets the journal touches, and what step 2 did with them. */
    buckets: 0,
    rebuilt: 0,
    deleted: 0,
    leftBelowFloor: 0,
    fineSkipped: 0,
    storeFloorTs: null,
    elapsedMs: null,
    walBytes: null,
  };
}

/** The journal's lines, parsed, in chunks of `size`; the header must be JOURNAL_HEADER. */
async function* journalChunks(deps, size) {
  let header = false;
  let n = 0;
  let chunk = [];
  for await (const raw of deps.openJournal()) {
    n += 1;
    const line = String(raw).replace(/\r$/, "");
    if (line === "") continue;
    if (!header) {
      if (line !== JOURNAL_HEADER) throw new RefusedError(`line ${n} is not the journal header ${JOURNAL_HEADER}`);
      header = true;
      continue;
    }
    try {
      chunk.push(parseJournalLine(line));
    } catch (err) {
      throw new RefusedError(`journal line ${n}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (chunk.length >= size) {
      yield chunk;
      chunk = [];
    }
  }
  if (!header) throw new RefusedError("the journal is empty: no header");
  if (chunk.length > 0) yield chunk;
}

/** Undo step 1 for one chunk: the swaps and archive rows back, and the rollups' shares out. */
async function undoChunk(deps, chunk, ctx) {
  const db = deps.dex;
  const out = { swaps: 0, archive: 0, hourlyMatched: 0, traderMatched: 0 };
  const { rows: restored } = await db.query(SQL_UNDO_SWAPS, [
    chunk.map((l) => l.id),
    chunk.map((l) => l.pair),
    chunk.map((l) => l.newAmountUsd),
    chunk.map((l) => l.newPriceUsd),
    chunk.map((l) => l.oldAmountUsd),
    chunk.map((l) => l.oldPriceUsd),
  ]);
  out.swaps = restored.length;
  const archive = await db.query(SQL_UNDO_ARCHIVE, [
    chunk.map((l) => l.block),
    chunk.map((l) => l.logIndex),
    chunk.map((l) => l.pair),
    chunk.map((l) => l.newAmountUsd),
    chunk.map((l) => l.newPriceUsd),
    chunk.map((l) => l.oldAmountUsd),
    chunk.map((l) => l.oldPriceUsd),
  ]);
  out.archive = archive.rowCount ?? 0;
  if (restored.length === 0) return out;

  // Exactly once: only the swaps this transaction restored give their USD back.
  const byId = new Map(chunk.map((l) => [l.id, l]));
  const deltas = restored.map((r) => {
    const l = byId.get(String(r.id));
    const row = {
      pair: String(r.pair).toLowerCase(),
      sender: String(r.sender ?? ""),
      recipient: String(r.recipient ?? ""),
      amount0Out: String(r.amount0_out ?? "0"),
      amount1Out: String(r.amount1_out ?? "0"),
      token0: String(r.token0).toLowerCase(),
      token1: String(r.token1).toLowerCase(),
    };
    return {
      pair: row.pair,
      block: Number(r.block),
      logIndex: Number(r.log_index),
      ts: Number(r.ts),
      amountUsd: (l.oldAmountUsd ?? 0) - (l.newAmountUsd ?? 0),
      priceUsd: null,
      trader: traderOf(row),
      buy: isBuy(row, ctx.weth),
    };
  });
  // No candle deltas (priceUsd is null): step 2 rebuilds the candles.
  const folded = foldRollups(deltas, Number.NEGATIVE_INFINITY);
  if (folded.hourly.length > 0) {
    const res = await db.query(SQL_UPDATE_HOURLY, [
      folded.hourly.map((h) => h.pair),
      folded.hourly.map((h) => h.hour),
      folded.hourly.map((h) => h.delta),
    ]);
    out.hourlyMatched = res.rowCount ?? 0;
  }
  if (folded.traders.length > 0) {
    const res = await db.query(SQL_UPDATE_TRADERS, [
      folded.traders.map((t) => t.pair),
      folded.traders.map((t) => t.trader),
      folded.traders.map((t) => t.buy),
      folded.traders.map((t) => t.sell),
    ]);
    out.traderMatched = res.rowCount ?? 0;
  }
  return out;
}

/**
 * The (interval, pair, bucket) keys a journal chunk's swaps sit in that step 2
 * has not met yet and may touch. `seen` maps a bucket start to the keys met
 * there, so forgetting old buckets walks bucket times, not keys. The store
 * floor is applied later, just before each rebuild (rebuildable).
 */
function chunkBuckets(chunk, fineFromTs, seen, summary) {
  const byInterval = new Map(PERSISTED_CANDLE_INTERVALS.map((i) => [i, new Map()]));
  for (const l of chunk) {
    for (const intervalSec of PERSISTED_CANDLE_INTERVALS) {
      const time = l.ts - (l.ts % intervalSec);
      const key = `${l.pair}|${intervalSec}|${time}`;
      let keys = seen.get(time);
      if (!keys) {
        keys = new Set();
        seen.set(time, keys);
      }
      if (keys.has(key)) continue;
      keys.add(key);
      summary.buckets += 1;
      if (FINE_INTERVALS.has(intervalSec) && time < fineFromTs) {
        summary.fineSkipped += 1;
        continue;
      }
      byInterval.get(intervalSec).set(key, { pair: l.pair, time });
    }
  }
  return byInterval;
}

/**
 * Can a bucket starting at `time` be rebuilt from `swaps`? Only if it starts
 * FLOOR_MARGIN_SEC or more above the store floor: below it the bucket has lost
 * swaps, and within that hour the pruner may be deleting them now, in no
 * particular order. A rebuild would drop them from a candle kept forever.
 */
function rebuildable(time, floor) {
  return floor !== null && time >= floor + FLOOR_MARGIN_SEC;
}

async function readFloor(deps) {
  const { rows } = await deps.dex.query(SQL_FLOOR);
  return num(rows[0]?.floor);
}

/**
 * Undo a journal (see UNDO in the header). Throws RefusedError or AbortError;
 * returns the summary, with `stopped` set when the dump window ended it.
 */
export async function runUndo(deps) {
  const { opts } = deps;
  if (inDumpWindow(deps.now())) {
    throw new RefusedError("inside the 00:30-05:45 UTC dump window: not starting");
  }
  if (typeof deps.openJournal !== "function") throw new RefusedError("an undo needs its journal");
  await prepareSessions(deps, "revalue-null-usd-undo");
  const weth = await checkReferencePool(deps);
  return measured(deps, emptyUndoSummary(opts), (summary) => undoRun(deps, weth, summary));
}

/** Both steps of an undo; fills `summary`. */
async function undoRun(deps, weth, summary) {
  const { opts, log } = deps;
  const gates = newGateState();
  const ctx = { weth };
  log(`${summary.mode}: undo of the journal ${opts.undo ?? "(injected)"}, ${opts.txRows} lines per transaction`);

  // Every line is read before anything is written: one it cannot read must not
  // stop the undo between its two steps (review b2r1l1-3).
  let total = 0;
  let newest = Number.NEGATIVE_INFINITY;
  try {
    for await (const chunk of journalChunks(deps, opts.txRows)) {
      total += chunk.length;
      for (const l of chunk) newest = Math.max(newest, l.ts);
    }
  } catch (err) {
    if (!(err instanceof RefusedError)) throw err;
    throw new RefusedError(
      `${err.message}; nothing was written. A torn last line is a slice the forward run never applied ` +
        "(it applies a slice only once all of its lines are on disk): remove that line and rerun",
    );
  }
  log(`journal read: ${total} lines`);
  // LIVE CANDLES (review b2r3l1-1): step 2 replaces whole buckets from a
  // snapshot of `swaps`, so none may be one the live tail still folds into. A
  // forward run journals no such swap, and as the live tail only moves on, one
  // check before step 1 covers the whole undo.
  if (total > 0) {
    const liveTs = await liveTailTs(deps);
    if (liveTs === null || newest > liveTs - LIVE_CUT_SEC) {
      throw new RefusedError(
        `the journal's newest swap (${isoOf(newest)}) is less than ${LIVE_CUT_SEC / 3_600} h older than the live ` +
          `tail's newest swap (${liveTs === null ? "none stored" : isoOf(liveTs)}), so step 2 would rebuild candles ` +
          `the live tail may still be writing (LIVE CANDLES); nothing was written; rerun the undo once the live ` +
          `tail has passed ${isoOf(newest + LIVE_CUT_SEC)}`,
      );
    }
  }

  // Step 1: the swaps, their archive twins, pair_hourly and pair_trader_stats.
  for await (const chunk of journalChunks(deps, opts.txRows)) {
    if ((await waitForGates(deps, gates)) === "window") {
      summary.stopped = true;
      log("stopping at the dump window: rerun the same --undo (restored rows are skipped)");
      return summary;
    }
    summary.chunks += 1;
    summary.lines += chunk.length;
    if (!opts.write) {
      const { rows } = await deps.dex.query(SQL_UNDO_PROBE, [
        chunk.map((l) => l.id),
        chunk.map((l) => l.pair),
        chunk.map((l) => l.newAmountUsd),
        chunk.map((l) => l.newPriceUsd),
        chunk.map((l) => l.block),
        chunk.map((l) => l.logIndex),
      ]);
      summary.swaps += Number(rows[0]?.swaps ?? 0);
      summary.archive += Number(rows[0]?.archive ?? 0);
      continue;
    }
    const res = await inTransaction(deps, deps.dex, () => undoChunk(deps, chunk, ctx));
    summary.swaps += res.swaps;
    summary.archive += res.archive;
    summary.hourlyMatched += res.hourlyMatched;
    summary.traderMatched += res.traderMatched;
    if (opts.pauseMs > 0) await deps.sleep(opts.pauseMs);
  }

  // Step 2: every bucket the journal touches, rebuilt from the swaps as they are now.
  const seen = new Map();
  let lowWater = Number.NEGATIVE_INFINITY;
  for await (const chunk of journalChunks(deps, opts.txRows)) {
    // The journal ascends batch by batch, so a bucket two days behind the
    // stream is not met again: forget it, and `seen` stays small. (Meeting one
    // again would only rebuild it twice.)
    const chunkMinTs = chunk.reduce((m, l) => Math.min(m, l.ts), Number.POSITIVE_INFINITY);
    lowWater = Math.max(lowWater, chunkMinTs - 2 * 86_400);
    for (const time of seen.keys()) if (time < lowWater) seen.delete(time);
    if (opts.write && (await waitForGates(deps, gates)) === "window") {
      summary.stopped = true;
      log("stopping at the dump window: rerun the same --undo (step 1 skips restored rows, step 2 redoes its rebuild)");
      return summary;
    }
    // After the gates: both pruners move on while a run is held (review b2r1l1-1).
    const byInterval = chunkBuckets(chunk, fineFromNow(deps), seen, summary);
    if (!opts.write) {
      const floor = await readFloor(deps);
      summary.storeFloorTs = floor;
      for (const keys of byInterval.values()) {
        for (const k of keys.values()) if (!rebuildable(k.time, floor)) summary.leftBelowFloor += 1;
      }
      continue;
    }
    const done = await inTransaction(deps, deps.dex, async () => {
      const n = { deleted: 0, rebuilt: 0, left: 0, floor: undefined };
      for (const [intervalSec, keys] of byInterval) {
        const list = [...keys.values()];
        // A coarse bucket reads a pair's whole day of swaps: few keys per statement.
        for (let i = 0; i < list.length; i += REBUILD_KEYS_PER_STATEMENT) {
          // The floor just before the statements that rebuild from the swaps above it.
          n.floor = await readFloor(deps);
          const batch = list.slice(i, i + REBUILD_KEYS_PER_STATEMENT);
          const part = batch.filter((k) => rebuildable(k.time, n.floor));
          n.left += batch.length - part.length;
          if (part.length === 0) continue;
          const pairs = part.map((k) => k.pair);
          const times = part.map((k) => k.time);
          const del = await deps.dex.query(SQL_REBUILD_DELETE, [pairs, times, intervalSec]);
          const up = await deps.dex.query(SQL_REBUILD_UPSERT, [pairs, times, intervalSec]);
          n.deleted += del.rowCount ?? 0;
          n.rebuilt += up.rowCount ?? 0;
        }
      }
      return n;
    });
    summary.deleted += done.deleted;
    summary.rebuilt += done.rebuilt;
    summary.leftBelowFloor += done.left;
    if (done.floor !== undefined) summary.storeFloorTs = done.floor;
    if (opts.pauseMs > 0) await deps.sleep(opts.pauseMs);
  }
  return summary;
}

// --------------------------------- reports ----------------------------------

/** Elapsed time and the server's WAL over it, for extrapolating a pilot run. */
function costLine(s) {
  const min = s.elapsedMs === null ? "n/a" : (s.elapsedMs / 60_000).toFixed(1);
  const wal = s.walBytes === null ? "n/a" : `${(s.walBytes / 1e9).toFixed(2)} GB`;
  return `  elapsed ${min} min; WAL the server wrote meanwhile (every session, not only this one): ${wal}`;
}

/** The closing report of a forward run, one line per fact, then one per UTC day. */
export function formatSummary(s) {
  const fmt = (v) => (v === null ? "n/a" : Number(v.toPrecision(6)).toString());
  const usd = (v) => `$${Math.round(v).toLocaleString("en-US")}`;
  const lines = [
    `DONE (${s.mode}${s.mode === "DRY-RUN" ? ", nothing written" : ""}) blocks [${s.fromBlock}, ${s.toBlock}]` +
      (s.stoppedAtBlock !== null || s.stopReason !== null
        ? ` STOPPED (${s.stopReason}) before ${s.stoppedAtBlock ?? "n/a"}`
        : "") +
      ` batches=${s.batches} targets=${s.targets}`,
    `  rated=${s.actions.rated} (price_usd too: ${s.pricedRows}; price_usd withheld (stored price not checked ` +
      `against the trade's pool): ${s.priceWithheld}; amount_usd ${usd(s.plannedUsd)}) ` +
      `norate=${s.actions.norate} deferred=${s.actions.deferred} nonative=${s.actions.nonative} ` +
      `inconsistent=${s.actions.inconsistent}`,
  ];
  if (s.mode === "WRITE") {
    lines.push(
      `  written: swaps=${s.written.swaps} archive=${s.written.archive}; ` +
        `casSkipped: swaps=${s.casSkipped.swaps} archive=${s.casSkipped.archive}`,
      `  rollups: pair_hourly ${s.rollups.hourlyMatched}/${s.rollups.hourlyKeys} hours (the rest already pruned); ` +
        `pair_trader_stats ${s.rollups.traderMatched}/${s.rollups.traderKeys} rows ` +
        `(${s.rollups.tradersWithoutAddress} swaps with no trader address); ` +
        `candles ${s.rollups.candleKeys} buckets (${s.rollups.fineSkipped} fine buckets past retention skipped)`,
    );
  } else {
    lines.push(
      `  planned rollups: pair_hourly ${s.rollups.hourlyKeys} hours, pair_trader_stats ${s.rollups.traderKeys} rows ` +
        `(${s.rollups.tradersWithoutAddress} swaps with no trader address), candles ${s.rollups.candleKeys} buckets ` +
        `(${s.rollups.fineSkipped} fine buckets past retention skipped)`,
    );
  }
  lines.push(
    `  rates used (USD per ETH): ${fmt(s.ratesUsed.min)}..${fmt(s.ratesUsed.max)}; store floor (earliest stored swap): ${
      s.storeFloorTs === null ? "none" : new Date(s.storeFloorTs * 1000).toISOString()
    }; live cut (newer swaps deferred): ${s.liveCutTs === null ? "none" : isoOf(s.liveCutTs)}`,
    costLine(s),
    "  per UTC day (of the swap's ts): rated / norate / deferred / nonative / inconsistent, amount_usd, " +
      "rated rows whose price_usd is withheld",
  );
  for (const [day, d] of [...s.byDay].sort(([x], [y]) => (x < y ? -1 : 1))) {
    lines.push(
      `    ${day}  ${d.rated} / ${d.norate} / ${d.deferred} / ${d.nonative} / ${d.inconsistent}  ${usd(d.usd)}` +
        `  withheld ${d.withheld}`,
    );
  }
  return lines.join("\n");
}

/** The closing report of an undo. */
export function formatUndoSummary(s) {
  return [
    `UNDO DONE (${s.mode}${s.mode === "DRY-RUN" ? ", nothing written" : ""})${s.stopped ? " STOPPED at the dump window" : ""} ` +
      `lines=${s.lines} chunks=${s.chunks}`,
    s.mode === "WRITE"
      ? `  restored: swaps=${s.swaps} archive=${s.archive}; pair_hourly rows=${s.hourlyMatched} pair_trader_stats rows=${s.traderMatched}`
      : `  restorable now: swaps=${s.swaps} archive=${s.archive}`,
    `  candle buckets touched=${s.buckets}` +
      (s.mode === "WRITE" ? ` rebuilt=${s.rebuilt} deleted=${s.deleted}` : "") +
      ` left (start below the store floor or within an hour above it)=${s.leftBelowFloor}` +
      ` fine past retention=${s.fineSkipped}`,
    costLine(s),
  ].join("\n");
}

// ----------------------------------- CLI ------------------------------------

/**
 * The exit code for a run's outcome (a usage error exits 1 before any run):
 * 2 refused, 4 aborted, 3 stopped at the dump window, 5 stopped at the store
 * floor, 0 done.
 */
export function exitCodeFor(outcome) {
  if (outcome.error !== undefined) return outcome.error instanceof RefusedError ? 2 : 4;
  const s = outcome.summary;
  if (s.stopReason === "window" || s.stopped === true) return 3;
  if (s.stopReason === "floor") return 5;
  return 0;
}

function usageText() {
  return (
    "Usage: node scripts/revalue-null-usd.mjs [--from-block N] [--to-block N] [--batch-blocks 10000]\n" +
    "         [--tx-rows 2000] [--pause-ms 250] [--reference-pool 0x...] [--fine-candle-days 30]\n" +
    "         [--statement-timeout-ms 60000] [--write [--journal <new file>]]\n" +
    "       node scripts/revalue-null-usd.mjs --undo <journal> [--tx-rows 2000] [--write]\n" +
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
  ]
    .filter(([, v]) => !v)
    .map(([k]) => k);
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
  // any connection, each slice appended whole and flushed before its
  // transaction (appendToJournal), or the run ends there.
  let journal;
  if (opts.write && opts.undo === null) {
    const journalPath = path.resolve(
      opts.journal ?? `revalue-null-usd-${new Date().toISOString().replace(/[:.]/g, "-")}.csv`,
    );
    let fd;
    try {
      fd = openSync(journalPath, "wx");
    } catch (err) {
      console.error(`ERROR: cannot create the undo journal ${journalPath}: ${err.message}`);
      process.exit(1);
    }
    try {
      appendToJournal(fd, `${JOURNAL_HEADER}\n`);
    } catch (err) {
      console.error(`ERROR: cannot write the undo journal ${journalPath}: ${err.message}`);
      process.exit(1);
    }
    journal = journalWriter(fd);
    console.log(`undo journal: ${journalPath}`);
  }
  let openJournal;
  if (opts.undo !== null) {
    const undoPath = path.resolve(opts.undo);
    try {
      accessSync(undoPath, fsConstants.R_OK);
    } catch (err) {
      console.error(`ERROR: cannot read the journal ${undoPath}: ${err.message}`);
      process.exit(1);
    }
    openJournal = () => createInterface({ input: createReadStream(undoPath), crlfDelay: Infinity });
  }

  const { default: pg } = await import("pg");
  const dex = new pg.Client({ connectionString: dexUrl });
  const explorer = explorerUrl === dexUrl ? dex : new pg.Client({ connectionString: explorerUrl });

  let code = 0;
  try {
    await dex.connect();
    if (explorer !== dex) await explorer.connect();
    const deps = {
      opts: { ...opts, weth },
      dex,
      explorer,
      headBlock,
      journal,
      openJournal,
      now: () => new Date(),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      log: (line) => console.log(line),
    };
    const summary = opts.undo !== null ? await runUndo(deps) : await run(deps);
    console.log(opts.undo !== null ? formatUndoSummary(summary) : formatSummary(summary));
    code = exitCodeFor({ summary });
  } catch (err) {
    console.error(`${err instanceof RefusedError ? "REFUSED" : "ABORTED"}: ${err instanceof Error ? err.message : String(err)}`);
    // Every refusal comes before the first write. An undo aborted later may have
    // restored swaps whose candles step 2 has not rebuilt yet.
    if (opts.undo !== null && !(err instanceof RefusedError)) {
      console.error("Rerun the same --undo before any forward run: a forward run would fold the restored swaps into those candles again.");
    }
    code = exitCodeFor({ error: err });
  } finally {
    await dex.end().catch(() => {});
    if (explorer !== dex) await explorer.end().catch(() => {});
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
