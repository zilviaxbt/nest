import { LIST_BY_QUOTE_LIMIT } from "../database/repositories/PgDexRepositories";
import type { IBackfillTracker, ILifecycle, ILogger, IRepositories, TokenListingRow } from "../interfaces";
import type { PriceService } from "../pricing";
import type { DexConfig, Pair } from "../types";
import { rawToNumber } from "../utils";

const DAY = 86400;

/**
 * Rebuilds pre-aggregated screener rows from pair_hourly + live pool liquidity.
 * Called periodically so `/listed-tokens` avoids rolling up thousands of pairs per request.
 */
export class TokenListingService {
  private readonly wnative: string;
  private readonly listedQuotes: Set<string>;
  private readonly excludeStableBases: boolean;
  private readonly minListingLiquidityUsd: number;
  // Handed over by TokenListingRefresher (the only production driver) so the
  // truncation warning below lands in the indexer log under its scope; bare
  // instances (tests, scripts) simply stay silent.
  private logger: ILogger | null = null;

  constructor(
    private readonly repos: IRepositories,
    private readonly price: PriceService,
    dex: DexConfig,
  ) {
    this.wnative = dex.wrappedNative.toLowerCase();
    this.listedQuotes = new Set(dex.listedQuotes.map((q) => q.toLowerCase()));
    this.excludeStableBases = dex.excludeStableBases;
    this.minListingLiquidityUsd = dex.minListingLiquidityUsd;
  }

  public attachLogger(logger: ILogger): void {
    this.logger = logger;
  }

  /** Full rebuild of token_listings from current DB state. */
  public async refresh(): Promise<number> {
    const since = Math.floor(Date.now() / 1000) - DAY;
    // Prefer hourly rollups. Falling back to swaps.windowStats scans millions
    // of rows synchronously and freezes the Nest API / event loop.
    const stats = await this.repos.pairHourly.rolling24h(since);
    // Materialize for /pairs / movers cold paths so they skip full pair_hourly scans.
    await this.repos.pairHourly.replaceMaterialized24h(stats.values());

    const ethUsd = await this.price.getNativeUsd();
    // DEGRADED-PRICING GUARD (2026-09-20): when the ETH/USD reference is
    // unavailable — every reference pool stale, e.g. the node frozen or deep
    // in catch-up — wethLiquidityUsd() reads 0 for EVERY pair, the liquidity
    // floor filters all of them, and the "empty market" write below would
    // wipe token_listings entirely (found live: the screener deleted itself
    // every 30s for days). No rate = no rebuild; the last-good listing keeps
    // serving until pricing returns.
    if (ethUsd === null && this.minListingLiquidityUsd > 0) {
      this.logger?.warn(
        "ETH/USD reference unavailable — skipping listings rebuild, keeping last-good rows",
      );
      return -1;
    }
    const pairs = await this.listablePairs();
    const tokenAddrs = new Set<string>();
    for (const pair of pairs) {
      tokenAddrs.add(pair.token0);
      tokenAddrs.add(pair.token1);
    }
    const tokens = await this.repos.tokens.getMany([...tokenAddrs]);
    // The isListable filter below reaches PriceService.isStablecoin, which keeps
    // its OWN memo and on a miss issues one SELECT per token — so this refresh
    // used to batch-load every token and then pay for them a second time, one
    // row at a time. This runs on the indexer role every 30s against the same
    // Postgres it is writing to. Hand the batch over instead.
    this.price.primeTokens(tokens.values());

    const byBase = new Map<
      string,
      {
        volume24hUsd: number;
        volume24hNative: number;
        txns24h: number;
        liquidityUsd: number;
        lastTs: number;
        primaryPool: string;
        deepestLiq: number;
        priceChange24h: number | null;
        pairCount: number;
      }
    >();

    // EVENT-LOOP YIELDS (2026-09-22): with ~1M pairs post-spam-wave, this loop
    // runs for MINUTES. Its per-pair awaits resolve on the microtask queue, so
    // they never let timers or I/O run — on the indexer role that starved the
    // live poller into a permanent skip-ahead sawtooth (lag never reached the
    // ≤150 gate line, so gap replay could not open after the 09-22 sync). A
    // macrotask yield every 2,048 pairs lets the poller breathe at a cost of
    // ~500 setImmediate hops per refresh.
    let scanned = 0;
    for (const pair of pairs) {
      if ((++scanned & 0x7ff) === 0) await new Promise<void>((r) => setImmediate(r));
      if (!(await this.isListable(pair))) continue;

      const liquidityUsd = this.wethLiquidityUsd(pair, tokens, ethUsd);
      if (liquidityUsd < this.minListingLiquidityUsd) continue;

      const pairStats = stats.get(pair.address);
      const base = this.baseToken(pair);
      const volNative = pairStats?.volumeNative ?? 0;
      const volUsd = ethUsd !== null ? volNative * ethUsd : (pairStats?.volumeUsd ?? 0);

      let priceChange24h: number | null = null;
      if (pairStats?.priceOpen && pairStats.priceClose && pairStats.priceOpen > 0) {
        priceChange24h = (pairStats.priceClose - pairStats.priceOpen) / pairStats.priceOpen;
      }

      const existing = byBase.get(base) ?? {
        volume24hUsd: 0,
        volume24hNative: 0,
        txns24h: 0,
        liquidityUsd: 0,
        lastTs: 0,
        primaryPool: pair.address,
        deepestLiq: -1,
        priceChange24h: null as number | null,
        pairCount: 0,
      };

      existing.volume24hUsd += volUsd;
      existing.volume24hNative += volNative;
      existing.txns24h += pairStats?.txCount ?? 0;
      existing.liquidityUsd += liquidityUsd;
      existing.pairCount += 1;
      if (pair.lastTs > existing.lastTs) existing.lastTs = pair.lastTs;

      const liqRank = liquidityUsd;
      if (liqRank > existing.deepestLiq) {
        existing.deepestLiq = liqRank;
        existing.primaryPool = pair.address;
        existing.priceChange24h = priceChange24h;
      }

      byBase.set(base, existing);
    }

    const now = Math.floor(Date.now() / 1000);
    const rows: TokenListingRow[] = [];
    let assembled = 0;
    for (const [address, agg] of byBase) {
      if ((++assembled & 0x7ff) === 0) await new Promise<void>((r) => setImmediate(r));
      if (!tokens.has(address) && !(await this.repos.tokens.get(address))) continue;
      rows.push({
        address,
        primaryPool: agg.primaryPool,
        volume24hUsd: agg.volume24hUsd,
        volume24hNative: agg.volume24hNative,
        txns24h: agg.txns24h,
        priceChange24h: agg.priceChange24h,
        liquidityUsd: agg.liquidityUsd > 0 ? agg.liquidityUsd : null,
        pairCount: agg.pairCount,
        lastTs: agg.lastTs,
        updatedAt: now,
      });
    }

    // Belt to the guard above: whatever future degradation zeroes out a
    // NONEMPTY market must also refuse the wipe — an empty write is only
    // legitimate when there are genuinely no pairs (fresh deployment).
    if (rows.length === 0 && pairs.length > 0) {
      this.logger?.warn(
        "Listings rebuild produced zero rows from a nonempty market — refusing to wipe token_listings",
      );
      return -1;
    }
    await this.repos.tokenListings.replaceAll(rows);
    return rows.length;
  }

  /** WETH TVL = 2 × WETH reserve — no graph walk. */
  private wethLiquidityUsd(
    pair: Pair,
    tokens: Map<string, { decimals: number }>,
    ethUsd: number | null,
  ): number {
    if (pair.token0 !== this.wnative && pair.token1 !== this.wnative) {
      // Non-WETH listed quotes: fall back to 0 here (rare); listing filter prefers WETH.
      return 0;
    }
    const weth = tokens.get(this.wnative);
    const decimals = weth?.decimals ?? 18;
    const wethReserve =
      pair.token0 === this.wnative
        ? rawToNumber(pair.reserve0, decimals)
        : rawToNumber(pair.reserve1, decimals);
    const native = wethReserve * 2;
    return ethUsd !== null ? native * ethUsd : 0;
  }

  /**
   * Every pool quoted in a listed asset (default: WETH), across the whole DB —
   * NOT just the most-recently-created ones. Limiting to recent pairs silently
   * dropped established tokens (and mispriced them from thin new pools).
   */
  private async listablePairs(): Promise<Pair[]> {
    const quotes = this.listedQuotes.size > 0 ? [...this.listedQuotes] : [this.wnative];
    const seen = new Set<string>();
    const out: Pair[] = [];
    for (const quote of quotes) {
      const pairs = await this.repos.pairs.listByQuote(quote);
      // The repo cap is a memory guard, not a paging knob — a result consuming
      // most of it means pair growth is closing in on the cliff that already
      // bit once (200k cap vs 233k WETH pairs: ~34k dormant pairs silently
      // dropped from every refresh, delisting their tokens). Warn every cycle
      // while true, loudly enough that the cap gets raised before it truncates.
      if (pairs.length >= LIST_BY_QUOTE_LIMIT * 0.8) {
        this.logger?.warn(
          "listByQuote result is within 20% of LIST_BY_QUOTE_LIMIT — raise the cap before pairs silently drop off the listing",
          { quote, pairs: pairs.length, limit: LIST_BY_QUOTE_LIMIT },
        );
      }
      for (const pair of pairs) {
        if (seen.has(pair.address)) continue;
        seen.add(pair.address);
        out.push(pair);
      }
    }
    return out;
  }

  private async isListable(pair: Pair): Promise<boolean> {
    if (this.listedQuotes.size > 0 && !this.listedQuotes.has(this.quoteToken(pair))) return false;
    if (this.excludeStableBases && (await this.price.isStablecoin(this.baseToken(pair)))) {
      return false;
    }
    return true;
  }

  private baseToken(pair: Pair): string {
    if (pair.token1 === this.wnative) return pair.token0;
    if (pair.token0 === this.wnative) return pair.token1;
    return pair.token0;
  }

  private quoteToken(pair: Pair): string {
    return this.baseToken(pair) === pair.token0 ? pair.token1 : pair.token0;
  }
}

/**
 * Cadence invariant (2026-09-23): the delay until the NEXT refresh must never
 * be shorter than the time the LAST refresh took. Against ~1M pairs a rebuild
 * runs for minutes; with a fixed interval below that, refreshes ran
 * back-to-back and owned the indexer's event loop around the clock — the live
 * tail never held a sub-150 trough and the gap-replay gate never opened. The
 * configured interval is a FLOOR, not a metronome. Exported for the pin test.
 */
export function nextRefreshDelayMs(intervalMs: number, lastDurationMs: number): number {
  return Math.max(intervalMs, lastDurationMs);
}

/** Periodic refresh of token_listings so the screener stays current. */
export class TokenListingRefresher implements ILifecycle {
  private readonly logger: ILogger;
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | null = null;
  private stopped = false;

  constructor(
    private readonly service: TokenListingService,
    private readonly intervalMs: number,
    logger: ILogger,
    private readonly tracker?: IBackfillTracker,
  ) {
    this.logger = logger.child("token-listings");
    // The service is constructed bare (no logger in its signature); wire our
    // scoped logger in so its pair-cap truncation warning reaches the log.
    service.attachLogger(this.logger);
  }

  private initialized = false;

  public async start(): Promise<void> {
    this.logger.info("started", { intervalMs: this.intervalMs });
    // Short delay so /health and /tokens respond first; each run then
    // schedules its own successor (see nextRefreshDelayMs — a fixed
    // setInterval below the refresh duration meant back-to-back grinds).
    this.stopped = false;
    this.timer = setTimeout(() => void this.cycle(), 5_000);
    this.timer.unref?.();
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.running) await this.running.catch(() => undefined);
  }

  /** Run one refresh, then self-schedule the next no sooner than it took. */
  private async cycle(): Promise<void> {
    const startedAt = Date.now();
    await this.runOnce();
    if (this.stopped) return;
    const durationMs = Date.now() - startedAt;
    const delayMs = nextRefreshDelayMs(this.intervalMs, durationMs);
    if (delayMs > this.intervalMs) {
      this.logger.warn("Refresh outlasted its interval — stretching the next delay to match", {
        intervalMs: this.intervalMs,
        durationMs,
        nextInMs: delayMs,
      });
    }
    this.timer = setTimeout(() => void this.cycle(), delayMs);
    this.timer.unref?.();
  }

  private async runOnce(): Promise<void> {
    // Mutex: overlapping rebuilds must not stack under load.
    if (this.running) return;
    this.running = (async () => {
      try {
        if (!this.initialized) {
          this.tracker?.start("token-listings", null, "Building screener rows");
        }
        const count = await this.service.refresh();
        if (!this.initialized) {
          this.tracker?.complete("token-listings", `${count.toLocaleString()} listings`);
          this.initialized = true;
        }
        this.logger.debug("Refreshed token listings", { count });
      } catch (err) {
        if (!this.initialized) {
          this.tracker?.fail("token-listings", err instanceof Error ? err.message : String(err));
        }
        this.logger.error("Token listing refresh failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    })();
    try {
      await this.running;
    } finally {
      this.running = null;
    }
  }
}
