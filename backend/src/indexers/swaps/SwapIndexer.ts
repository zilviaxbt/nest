import type {
  ArchivedSwap,
  IEventHandler,
  ILifecycle,
  ILogger,
  IMetrics,
  IRepositories,
} from "../../interfaces";
import type { CandleRollupService } from "../../services/CandleRollupService";
import type { ClampPnlRollupService } from "../../services/ClampPnlRollupService";
import type { TraderRollupService } from "../../services/TraderRollupService";
import type { VolumeRollupService } from "../../services/VolumeRollupService";
import type { PairService } from "../../services";
import {
  HISTORICAL_RATE_MAX_AGE_SEC,
  valuationAtRate,
  type DeferredRate,
  type HistoricalValuation,
  type IHistoricalNativeUsd,
  type PriceService,
} from "../../pricing";
import type { DecodedEvent, Pair, Swap } from "../../types";
import { mapWithConcurrency } from "../../utils/concurrency";
import { v4Amounts, v4SyntheticAddress, v4VirtualReserves } from "../v4/v4Identity";

/** ABI name the registry assigns to Uniswap V3 pool logs. */
const V3_ABI = "UniswapV3Pool";
/** ABI name the registry assigns to V4 PoolManager logs. */
const V4_ABI = "UniswapV4PoolManager";

/** Concurrent UPDATEs at flush hit distinct rows, so a small pool is safe. */
const FLUSH_CONCURRENCY = 8;
/** At most one unknown-pool drop line per this interval (a trapped hot pool drops thousands an hour). */
const UNKNOWN_POOL_LOG_INTERVAL_MS = 60_000;
/** At most one line per this interval on swaps valued at their own time's rate (a replay runs for hours). */
const TRADE_RATE_LOG_INTERVAL_MS = 10 * 60_000;

/** Directional amounts as the V2 `amountXIn/Out` convention. */
interface Directional {
  amount0In: string;
  amount1In: string;
  amount0Out: string;
  amount1Out: string;
}

/**
 * A buffered swap plus the pair orientation it was decoded against. Carried
 * through the flush so the archive side does not need a second pair read.
 */
interface PendingSwap {
  swap: Swap;
  baseIsToken0: boolean;
  /**
   * The traded (non-quote) token. Clamp-PnL accounts per TOKEN, not per pool
   * (owner ruling 2026-08-23): a coin trading across its v2/v3/v4 pools is one
   * position, and splitting cost basis by pool would disagree with the wallet
   * pages over the same trader.
   */
  baseToken: string;
  /**
   * Set while the swap's figures that need a native/USD rate wait for the
   * trade's own rate (a gap replay of an old range); see valueAtTradeRate.
   */
  rateDeferred?: DeferredRate;
}

/** Chain-latest V3 sqrtPriceX96 observed for one pool within the current batch. */
interface PendingSqrtPrice {
  sqrtPriceX96: string;
  block: number;
  logIndex: number;
  ts: number;
}

/**
 * Chain-latest V4 pool state within the current batch. Every v4 Swap carries
 * post-swap sqrtPriceX96 AND active liquidity, so price and virtual reserves
 * both update with zero RPC (v3 needs the state refresher for balances).
 */
interface PendingV4State {
  sqrtPriceX96: string;
  reserve0: string;
  reserve1: string;
  block: number;
  logIndex: number;
  ts: number;
}

/**
 * SwapIndexer — records every trade and its computed value, for both Uniswap V2
 * and V3 pools. Buffers swaps per log batch and flushes the insert plus all
 * four derived writes (candles, hourly volume, trader stats, archive) as ONE
 * transaction — a rollup failure rolls the swap insert back with it, so a
 * flush either lands whole or leaves nothing behind.
 */
export class SwapIndexer implements IEventHandler, ILifecycle {
  public readonly name = "SwapIndexer";
  public readonly events = ["Swap"] as const;
  private readonly logger: ILogger;
  private readonly wnative: string;
  private readonly v4Managers: Set<string>;
  private pending: PendingSwap[] = [];
  /** Tail of the flush queue — see flush(). */
  private flushChain: Promise<void> = Promise.resolve();
  private readonly pendingSqrtPrice = new Map<string, PendingSqrtPrice>();
  private readonly pendingV4State = new Map<string, PendingV4State>();
  /** v4 swaps dropped since boot because their pool was not in `pairs` (see handleEvent). */
  private v4UnknownPoolCount = 0;
  private v4UnknownPoolLoggedAt = 0;
  /** Swaps valued at their own time's rate since boot, and those that found none (valueAtTradeRate). */
  private tradeRateValued = 0;
  private tradeRateUnpriced = 0;
  private tradeRateLoggedAt = 0;

  constructor(
    private readonly pairService: PairService,
    private readonly priceService: PriceService,
    /**
     * The full DEX repository set, not individual repos: flush needs the
     * `transaction` seam so the swap insert and every rollup land on one
     * connection/commit (mirrors CoreIndexer.commitWindow over the explorer set).
     */
    private readonly repos: IRepositories,
    private readonly candleRollup: CandleRollupService,
    private readonly volumeRollup: VolumeRollupService,
    private readonly traderRollup: TraderRollupService,
    private readonly metrics: IMetrics | undefined,
    logger: ILogger,
    // Trails `logger` so existing wiring keeps compiling; without it every pool
    // is treated as base=token0, which inverts the side of WETH-as-token0 pools.
    wrappedNative = "",
    // V4 PoolManager allowlist — a v4 Swap from any other emitter is spoofable
    // (attacker-chosen PoolId) and dropped. Empty = no v4 swaps accepted.
    v4Managers: string[] = [],
    // Verified-PnL clamp rollup (Top Traders) — rides the same transaction.
    private readonly clampPnl?: ClampPnlRollupService,
    // The native/USD rate at past moments (HistoricalNativeUsd). A swap whose
    // reference state lies in its future (a gap replay of an old range) is
    // valued at its own time's rate from it at flush; without it such a swap
    // keeps no USD on WETH pools and no native amount on stable-quoted ones.
    private readonly historicalRates?: Pick<IHistoricalNativeUsd, "ratesAt">,
  ) {
    this.logger = logger.child("swap-indexer");
    this.wnative = wrappedNative.toLowerCase();
    this.v4Managers = new Set(v4Managers.map((m) => m.toLowerCase()));
  }

  public async start(): Promise<void> {
    // Refuse to run rather than warn. Without a wrapped native every pool falls
    // back to base=token0, which inverts buy/sell on every WETH-as-token0 pool —
    // about 89% of trades here. Nothing downstream can detect that, because the
    // rows it writes are well-formed and merely wrong, so a warning in a log is
    // not a sufficient guard: it already let ~1M mis-sided rows accumulate.
    if (!this.wnative) {
      throw new Error(
        "SwapIndexer cannot start without a wrapped native address: buy/sell " +
          "would be inverted on every pool holding it as token0. " +
          "Set WRAPPED_NATIVE_ADDRESS.",
      );
    }
    this.logger.info("started", { events: this.events });
  }

  public async stop(): Promise<void> {
    await this.flush();
  }

  /** v4 swaps dropped since boot for an unregistered pool (process-local; resets on restart). */
  public unknownV4PoolDrops(): number {
    return this.v4UnknownPoolCount;
  }

  /**
   * `at` is set only by V4SwapReconciler for a swap refilled long after it
   * traded: it is then valued at the trade's own rate and pool state (see
   * PriceService.valueSwap), never at today's. The live dispatcher omits it.
   */
  public async handleEvent(event: DecodedEvent, at?: HistoricalValuation): Promise<void> {
    const isV4 = event.abi === V4_ABI;
    let pair;
    if (isV4) {
      // The singleton is the trust boundary — and its address must NEVER be
      // fed to `ensure` (there is no pool contract behind a v4 swap; the lazy
      // resolver would eth_call the manager and grind the retry budget).
      if (!this.v4Managers.has(event.contract.toLowerCase())) return;
      const poolId = String(event.args.id ?? "");
      if (poolId.length !== 66) return;
      pair = await this.pairService.getKnown(v4SyntheticAddress(poolId));
      if (!pair) {
        // The pool's Initialize has not been ingested (it sits in a pending
        // ingest_gaps range, a parked range, or below the Initialize backfill
        // cursor). The swap is DROPPED and the caller's watermark still moves
        // past it: registering the pool later (gap replay, Initialize backfill)
        // never revisits these blocks. V4SwapReconciler is what refills it —
        // it re-reads the node's v4 Swap logs and dispatches the ones missing
        // from swap_archive once the pool is known, within the swap-retention
        // window only (V4_SWAP_RECONCILE_ENABLED). Outside that window, or
        // with the reconciler off, the drop is permanent.
        this.v4UnknownPoolCount++;
        const now = Date.now();
        if (now - this.v4UnknownPoolLoggedAt >= UNKNOWN_POOL_LOG_INTERVAL_MS) {
          this.v4UnknownPoolLoggedAt = now;
          this.logger.info("v4 swap dropped: pool not registered yet (reconciler refills it once known)", {
            poolId,
            block: event.block,
            droppedSinceBoot: this.v4UnknownPoolCount,
          });
        }
        return;
      }
    } else {
      pair = await this.pairService.ensure(event.contract, event.block, event.ts);
      if (!pair) return;
    }

    const isV3 = event.abi === V3_ABI;
    const amounts = isV4
      ? this.v4DirectionalAmounts(event)
      : isV3
        ? this.v3Amounts(event)
        : this.v2Amounts(event);

    // The pool as this trade left it, which the valuation's dust check runs
    // against instead of the stored row: for every v4 swap, on the live path
    // and on a refill alike, and for a v3 swap on a pool without WETH (below).
    // The live v4 path cannot use the row getKnown serves instead: it is
    // cached with no expiry, so a pool initialized while the indexer runs
    // stays at its Initialize-time zero reserves there (every dust print
    // passed; in review a 1-wei buy against 1 raw USDG was stored at $1e12),
    // and one first read after a restart keeps that read's reserves (an
    // honest price after a move of more than 50x was dropped).
    let tradeTimePair: Pair | null = null;
    // A v3 WETH pool's post-swap state. The valuation checks only a replayed
    // swap's price against it (the reference lies in the trade's future);
    // the live tail's price keeps the stored row's check.
    let v3WethState: Pair | undefined;
    const v3WithoutWeth = isV3 && pair.token0 !== this.wnative && pair.token1 !== this.wnative;
    if (isV4) {
      // Post-swap state rides on every v4 Swap: price always; virtual reserves
      // whenever the pool reports active liquidity (a custom-accounting hook
      // can emit liquidity=0 — keep the last known reserves, price-only then).
      const sqrtPriceX96 = String(event.args.sqrtPriceX96 ?? "0");
      const reserves = v4VirtualReserves(
        this.toBigInt(event.args.liquidity),
        this.toBigInt(event.args.sqrtPriceX96),
      );
      if (reserves) {
        tradeTimePair = {
          ...pair,
          reserve0: reserves.reserve0.toString(),
          reserve1: reserves.reserve1.toString(),
          sqrtPriceX96,
          // The state is this trade's own, however new the stored row is: a
          // gap replay's v4 swap is checked against it, not left unpriced as a
          // stable-quoted v2/v3 replay is (PriceService.valueStableQuoted).
          lastBlock: event.block,
          lastTs: event.ts,
        };
      }
      if (reserves) {
        this.keepLatestV4State(pair.address, {
          sqrtPriceX96,
          reserve0: reserves.reserve0.toString(),
          reserve1: reserves.reserve1.toString(),
          block: event.block,
          logIndex: event.logIndex,
          ts: event.ts,
        });
      } else if (sqrtPriceX96 !== "0") {
        this.keepLatestSqrtPrice(pair.address, {
          sqrtPriceX96,
          block: event.block,
          logIndex: event.logIndex,
          ts: event.ts,
        });
      }
    } else if (isV3 && event.args.sqrtPriceX96 !== undefined && event.args.sqrtPriceX96 !== null) {
      // Coalesced like the swaps below: dispatch delivers completion-ordered, so
      // per-event UPDATEs on a hot pool queued on one row lock and could land a
      // mid-block price last. Keep the chain-latest by (block, logIndex) and
      // write once per pool at flush.
      this.keepLatestSqrtPrice(pair.address, {
        sqrtPriceX96: String(event.args.sqrtPriceX96),
        block: event.block,
        logIndex: event.logIndex,
        ts: event.ts,
      });
      // A v3 row cannot be the pool a stable-quoted price is checked against
      // (on a pool without WETH that valuation is the only one reading the
      // state). Its reserves are token balances read at the chain head, when
      // the pool is first stored and then only by V3StateRefresher, which
      // re-reads recently created pools only, while its last_ts follows the
      // swaps: a pool a gap replay first stores, or one quiet since its last
      // re-read, holds today's balances under a time that looks like the
      // trade's. A v3 Swap reports the pool's post-swap price and active
      // liquidity, with v4's Q64.96 math, so the check uses that state, as on
      // v4. The row keeps its balances, and a live WETH pool's check keeps the
      // row; a replayed WETH swap is checked against the state (v3WethState).
      const reserves = v4VirtualReserves(
        this.toBigInt(event.args.liquidity),
        this.toBigInt(event.args.sqrtPriceX96),
      );
      if (reserves) {
        const state: Pair = {
          ...pair,
          reserve0: reserves.reserve0.toString(),
          reserve1: reserves.reserve1.toString(),
          sqrtPriceX96: String(event.args.sqrtPriceX96),
          lastBlock: event.block,
          lastTs: event.ts,
        };
        if (v3WithoutWeth) tradeTimePair = state;
        else v3WethState = state;
      }
    }

    // The block time lets the live path judge the native/USD reference against
    // the trade rather than the wall clock (a catch-up days behind keeps its
    // USD; a gap replay of an old range is not valued at today's rate, but
    // at its own time's, at flush: valueAtTradeRate).
    let valuation = await this.priceService.valueSwap(
      tradeTimePair ?? pair,
      amounts.amount0In,
      amounts.amount1In,
      amounts.amount0Out,
      amounts.amount1Out,
      at,
      event.ts,
      v3WethState,
    );
    // A refill with no trade-time reserves to dust-check the execution price
    // against (only today's): an unchecked price could set a candle's
    // high/low forever. A live v2 or v4 swap without them is checked against
    // the row, which a stable-quoted swap accepts only from within 900 s
    // after it. A v3 row's balances carry no time of their own, so a v3 swap
    // on a pool without WETH that reports no active liquidity gets no USD
    // price; its USD stays.
    if (at && !tradeTimePair) valuation = { ...valuation, price: null, priceUsd: null };
    if (v3WithoutWeth && !tradeTimePair) valuation = { ...valuation, priceUsd: null };

    const baseIsToken0 = this.baseIsToken0(pair.token0, pair.token1);

    this.pending.push({
      swap: {
        id: `${event.block}-${event.logIndex}`,
        pair: pair.address,
        block: event.block,
        ts: event.ts,
        txHash: event.txHash,
        logIndex: event.logIndex,
        sender: String(event.args.sender ?? ""),
        // V4 Swap has no recipient — the router lands in trader attribution
        // via the sender fallback (tx.from resolution is a noted follow-up).
        recipient: isV4 ? "" : String(event.args.recipient ?? event.args.to ?? ""),
        amount0In: amounts.amount0In,
        amount1In: amounts.amount1In,
        amount0Out: amounts.amount0Out,
        amount1Out: amounts.amount1Out,
        price: valuation.price,
        priceUsd: valuation.priceUsd,
        amountNative: valuation.amountNative,
        amountUsd: valuation.amountUsd,
      },
      baseIsToken0: baseIsToken0,
      baseToken: (baseIsToken0 ? pair.token0 : pair.token1).toLowerCase(),
      rateDeferred: valuation.rateDeferred,
    });
  }

  /**
   * Serialized entry point. GapReplayer drains skipped ranges through
   * LogPoller.ingestRange WHILE the live loop is running its own windows —
   * two independent call chains into this one instance, with nothing between
   * them. The additive rollups tolerate that (their upserts are `x = x +
   * excluded.x`), but trader_pnl is a whole-row read-modify-write: two
   * overlapping flushes both read the same base row and the second write
   * silently erases the first batch's PnL. Chaining flushes makes the
   * "serialized writer" the clamp's correctness depends on an enforced fact
   * rather than an assumption.
   */
  public async flush(): Promise<void> {
    const run = this.flushChain.then(
      () => this.flushInner(),
      () => this.flushInner(),
    );
    // Keep the chain alive after a failed flush; the caller still sees `run`.
    this.flushChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async flushInner(): Promise<void> {
    // Pair state first, so a pool's spot price is current before any reader
    // triggered by the swap rows below looks at it. Flushed independently of
    // `pending`: a valuation failure can leave a buffered price with no swap.
    if (this.pendingSqrtPrice.size > 0) {
      const prices = [...this.pendingSqrtPrice.entries()];
      this.pendingSqrtPrice.clear();
      try {
        await mapWithConcurrency(prices, FLUSH_CONCURRENCY, ([address, p]) =>
          this.repos.pairs.updateSqrtPrice(address, p.sqrtPriceX96, p.block, p.ts),
        );
      } catch (err) {
        // Put the batch back (latest-wins against anything buffered since) so
        // the caller's retry still writes these pools' prices; rethrow so the
        // watermark never advances over a failed flush.
        for (const [address, p] of prices) this.keepLatestSqrtPrice(address, p);
        throw err;
      }
    }

    // V4 pool state (price + virtual reserves) — same contract as above.
    if (this.pendingV4State.size > 0) {
      const states = [...this.pendingV4State.entries()];
      this.pendingV4State.clear();
      try {
        await mapWithConcurrency(states, FLUSH_CONCURRENCY, ([address, s]) =>
          this.repos.pairs.updateV3State(
            address,
            s.sqrtPriceX96,
            s.reserve0,
            s.reserve1,
            s.block,
            s.ts,
          ),
        );
      } catch (err) {
        for (const [address, s] of states) this.keepLatestV4State(address, s);
        throw err;
      }
    }

    if (this.pending.length === 0) return;
    // Collapse by PK first: a failed flush restores the batch AND the retry
    // re-dispatches the same window, so the same swap can sit here twice. The
    // insert would dedupe the row, but `fresh` below matches by id — a duplicate
    // would ride through it into the additive rollups and double-count.
    const byId = new Map<string, PendingSwap>();
    for (const p of this.pending) {
      if (!byId.has(p.swap.id)) byId.set(p.swap.id, p);
    }
    const pending = [...byId.values()];
    this.pending = [];
    try {
      // Before anything is written, so the swap row, its archive row and
      // every rollup below carry the same figures.
      await this.valueAtTradeRate(pending);
      const batch = pending.map((p) => p.swap);
      // ONE transaction for the insert + all four derived writes. The insert
      // reports which rows were genuinely NEW (the swaps PK dedupes re-ingested
      // rows), and only those feed the rollups: candle/hourly/trader rollups
      // are additive upserts, so re-applying a swap that already exists — a
      // GapReplayer range overlapping ingested blocks, or a crash-replayed live
      // window — would double-count its volume forever. A swap already present
      // has, by construction, already been rolled up — which is exactly what
      // the atomic commit guarantees: swap row and rollups exist together or
      // not at all. (Pre-P1 these were five separate transactions; a crash
      // between them left a swap inserted but under-rolled-up. That partial
      // window is gone — a rollup failure now rolls the insert back too, and
      // the restored batch replays whole.)
      let freshCount = 0;
      await this.repos.transaction(async (tx) => {
        const insertedIds = new Set(await tx.swaps.insertMany(batch));
        if (insertedIds.size === 0) return;
        const fresh = pending.filter((p) => insertedIds.has(p.swap.id));
        const freshSwaps = fresh.map((p) => p.swap);
        await this.candleRollup.applyMany(freshSwaps, tx.candles);
        await this.volumeRollup.applyMany(freshSwaps, tx.pairHourly);
        await this.traderRollup.applyMany(freshSwaps, tx.traderStats);
        // Verified-PnL clamp accumulators — order-sensitive, whole-row state;
        // only genuinely-new swaps feed it (same dedupe contract as above).
        if (this.clampPnl) await this.clampPnl.applyMany(fresh, tx.traderPnl);
        await tx.swapArchive.insertMany(this.toArchive(fresh));
        freshCount = freshSwaps.length;
      });
      if (freshCount > 0) this.metrics?.recordSwapsIngested?.(freshCount);
    } catch (err) {
      // Restore the batch ahead of anything buffered mid-failure, so the
      // caller's retry re-flushes it in order. Clearing before the insert used
      // to DROP the whole batch on failure while the poller's watermark moved
      // on — silent data loss. Re-flushing is safe AND complete: the failed
      // transaction rolled everything back (insert included), so the retry
      // re-inserts and re-rolls-up the whole batch; against data that DID land
      // earlier, the insert dedupes on the swaps PK and only fresh rows feed
      // the rollups.
      this.pending = pending.concat(this.pending);
      throw err;
    }
  }

  /**
   * Values the swaps PriceService left to their own time's rate (rateDeferred:
   * a gap replay of an old range, whose native/USD reference state lies in
   * its future) at that rate, before the flush writes them. The rate is
   * HistoricalNativeUsd's rule (the median of the latest five reference
   * trades of at least 0.01 WETH within 900 s at or before the trade) over
   * the reference pool's stored trades and this batch's own: a replayed
   * window stores the reference pool's trades of the same stretch in the
   * same flush, and they count. A swap with no such trade stays unpriced.
   *
   * One read per cluster of trade times, not per swap: a cluster ends where
   * two times lie more than 900 s apart, which no sample spans, so a replay
   * chunk pays one read. A read that fails fails the flush, as a failed write
   * does, and the kept batch is valued again on the retry. A reference trade
   * a later flush stores counts only for that flush's swaps: one in the next
   * replay chunk with the same second as this chunk's last swaps, one still
   * being dispatched when the live loop's flush took part of this chunk, and
   * every one in an older range still owed. The replayer drains the newest
   * range first (GapReplayer's newestGap), so a swap in the first 900 s of a
   * range whose sample would reach into the range below it, or into a chunk
   * parked there, is valued from the reference trades stored so far: a
   * median of fewer than five, or none and no USD. The history backfill
   * (LogPoller.backfillLoop, which runs on a fresh store or once
   * BACKFILL_BLOCKS reaches past the stored floor) walks down from the boot
   * head a chunk at a time, so it flushes every chunk before the chunk below
   * it: each chunk's swaps are valued from that chunk's own reference trades
   * alone, and those before its first one find none and keep no USD.
   */
  private async valueAtTradeRate(pending: PendingSwap[]): Promise<void> {
    const source = this.historicalRates;
    if (!source) return;
    const deferred = pending.filter((p) => p.rateDeferred);
    if (deferred.length === 0) return;

    const batch = pending.map((p) => p.swap);
    const rates = new Map<number, number | null>();
    for (const span of tradeTimeClusters(deferred.map((p) => p.swap.ts))) {
      for (const [ts, rate] of await source.ratesAt(span, batch)) rates.set(ts, rate);
    }

    let unpriced = 0;
    for (const p of deferred) {
      const s = p.swap;
      const rate = rates.get(s.ts) ?? null;
      if (rate === null) unpriced++;
      const v = valuationAtRate(
        {
          price: s.price,
          priceUsd: s.priceUsd,
          amountNative: s.amountNative,
          amountUsd: s.amountUsd,
          rateDeferred: p.rateDeferred,
        },
        rate,
      );
      p.swap = { ...s, price: v.price, priceUsd: v.priceUsd, amountNative: v.amountNative, amountUsd: v.amountUsd };
      p.rateDeferred = undefined;
    }

    this.tradeRateValued += deferred.length - unpriced;
    this.tradeRateUnpriced += unpriced;
    const now = Date.now();
    if (now - this.tradeRateLoggedAt >= TRADE_RATE_LOG_INTERVAL_MS) {
      this.tradeRateLoggedAt = now;
      this.logger.info("replayed swaps valued at their own time's ETH/USD rate", {
        valuedSinceBoot: this.tradeRateValued,
        withoutRateSinceBoot: this.tradeRateUnpriced,
      });
    }
  }

  /** Buffer a pool's sqrtPrice, keeping whichever is chain-latest by (block, logIndex). */
  private keepLatestSqrtPrice(address: string, next: PendingSqrtPrice): void {
    const prev = this.pendingSqrtPrice.get(address);
    if (
      !prev ||
      next.block > prev.block ||
      (next.block === prev.block && next.logIndex > prev.logIndex)
    ) {
      this.pendingSqrtPrice.set(address, next);
    }
  }

  /** Buffer a v4 pool's full state, keeping whichever is chain-latest. */
  private keepLatestV4State(address: string, next: PendingV4State): void {
    const prev = this.pendingV4State.get(address);
    if (
      !prev ||
      next.block > prev.block ||
      (next.block === prev.block && next.logIndex > prev.logIndex)
    ) {
      this.pendingV4State.set(address, next);
    }
  }

  private toArchive(pending: PendingSwap[]): ArchivedSwap[] {
    const out: ArchivedSwap[] = [];
    for (const { swap, baseIsToken0 } of pending) {
      const trader = (swap.recipient || swap.sender || "").toLowerCase();
      if (!trader) continue;
      // Same orientation as the trader rollup: base leaving the pool is a buy.
      // V3's signed amounts are already normalized into In/Out by `v3Amounts`.
      const baseOut = Number(baseIsToken0 ? swap.amount0Out : swap.amount1Out);
      const side = baseOut > 0 ? "buy" : "sell";
      out.push({
        txHash: swap.txHash,
        logIndex: swap.logIndex,
        pair: swap.pair.toLowerCase(),
        trader,
        side,
        amountUsd: swap.amountUsd,
        amountNative: swap.amountNative,
        priceUsd: swap.priceUsd,
        ts: swap.ts,
        block: swap.block,
      });
    }
    return out;
  }

  /** The non-WETH side is the "base", matching TraderRollupService/AnalyticsService. */
  private baseIsToken0(token0: string, token1: string): boolean {
    if (token1 === this.wnative) return true;
    if (token0 === this.wnative) return false;
    return true;
  }

  private v2Amounts(event: DecodedEvent): Directional {
    return {
      amount0In: String(event.args.amount0In ?? "0"),
      amount1In: String(event.args.amount1In ?? "0"),
      amount0Out: String(event.args.amount0Out ?? "0"),
      amount1Out: String(event.args.amount1Out ?? "0"),
    };
  }

  private v3Amounts(event: DecodedEvent): Directional {
    const a0 = this.toBigInt(event.args.amount0);
    const a1 = this.toBigInt(event.args.amount1);
    return {
      amount0In: a0 > 0n ? a0.toString() : "0",
      amount0Out: a0 < 0n ? (-a0).toString() : "0",
      amount1In: a1 > 0n ? a1.toString() : "0",
      amount1Out: a1 < 0n ? (-a1).toString() : "0",
    };
  }

  /** V4 amounts are the swapper's balance delta — the exact MIRROR of v3:
   * negative = paid into the pool. v4Amounts (v4Identity) owns the flip. */
  private v4DirectionalAmounts(event: DecodedEvent): Directional {
    const q = v4Amounts(this.toBigInt(event.args.amount0), this.toBigInt(event.args.amount1));
    return {
      amount0In: q.amount0In.toString(),
      amount1In: q.amount1In.toString(),
      amount0Out: q.amount0Out.toString(),
      amount1Out: q.amount1Out.toString(),
    };
  }

  private toBigInt(value: unknown): bigint {
    try {
      return BigInt(String(value ?? "0"));
    } catch {
      return 0n;
    }
  }
}

/**
 * Distinct trade times, ascending, split wherever two lie more than
 * HISTORICAL_RATE_MAX_AGE_SEC apart. A rate at `t` samples reference trades
 * from [t − 900 s, t] only, so no trade can serve both sides of such a split,
 * and each cluster's read covers no more than its own stretch.
 */
function tradeTimeClusters(ts: readonly number[]): number[][] {
  const out: number[][] = [];
  for (const t of [...new Set(ts)].sort((a, b) => a - b)) {
    const cluster = out[out.length - 1];
    if (cluster && t - cluster[cluster.length - 1] <= HISTORICAL_RATE_MAX_AGE_SEC) cluster.push(t);
    else out.push([t]);
  }
  return out;
}
