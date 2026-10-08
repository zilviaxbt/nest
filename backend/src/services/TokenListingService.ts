import { LIST_BY_QUOTE_LIMIT } from "../database/repositories/PgDexRepositories";
import type {
  IBackfillTracker,
  ILifecycle,
  ILogger,
  IMetaRepository,
  IRepositories,
  PairWindowStats,
} from "../interfaces";
import { fmtClock } from "../monitoring/chainState";
import {
  ChangeGatedRecord,
  LISTINGS_LAST_REFRESH_KEY,
  nextListingsRecord,
  parseListingsRefreshRecord,
  type ListingsOutcome,
  type ListingsRefreshRecord,
} from "../monitoring/metaRecords";
import { STABLE_SYMBOLS, type PriceService } from "../pricing";
import type { DexConfig, Pair } from "../types";
import { legacyListingRows } from "./tokenListingLegacy";

const DAY = 86400;

/** One rebuild's outcome; `rows` is set only when the table was rebuilt. */
export interface ListingRefreshResult {
  outcome: Exclude<ListingsOutcome, "error">;
  rows: number | null;
}

/**
 * Where the S6–S13 fold of {@link TokenListingService.refresh} runs.
 *
 * ROLLBACK SWITCH (same idiom as DEX_META_BACKEND): flip to "in-process" and
 * deploy to route the rebuild back through the reference JS loop
 * (tokenListingLegacy.ts). Safe in both directions — the table shape is
 * unchanged and there is no migration — but "in-process" brings back the
 * LIST_BY_QUOTE_LIMIT cap (500k of 1,024,871 WETH pairs seen; ~478k dormant
 * pairs silently delisted) and the minutes-long loop on the indexer role.
 * No env knob on purpose: the choice is a deploy, not a runtime toggle.
 * Delete the switch and the legacy module after one clean production week.
 */
export const TOKEN_LISTING_REBUILD: "sql" | "in-process" = "sql";

/**
 * Rebuilds pre-aggregated screener rows from pair_hourly + live pool liquidity.
 * Called periodically so `/listed-tokens` avoids rolling up thousands of pairs per request.
 */
export class TokenListingService {
  private readonly wnative: string;
  private readonly listedQuotes: Set<string>;
  private readonly excludeStableBases: boolean;
  private readonly minListingLiquidityUsd: number;
  /** dex.stablecoins, lowercase — the address half of PriceService.isStablecoin. */
  private readonly stableAddresses: readonly string[];
  // Handed over by TokenListingRefresher (the only production driver) so the
  // warnings and the per-cycle info line below land in the indexer log under
  // its scope; bare instances (tests, scripts) simply stay silent.
  private logger: ILogger | null = null;

  constructor(
    private readonly repos: IRepositories,
    private readonly price: PriceService,
    dex: DexConfig,
    private readonly rebuildMode: "sql" | "in-process" = TOKEN_LISTING_REBUILD,
  ) {
    this.wnative = dex.wrappedNative.toLowerCase();
    this.listedQuotes = new Set(dex.listedQuotes.map((q) => q.toLowerCase()));
    this.excludeStableBases = dex.excludeStableBases;
    this.minListingLiquidityUsd = dex.minListingLiquidityUsd;
    this.stableAddresses = dex.stablecoins.map((s) => s.toLowerCase());
  }

  public attachLogger(logger: ILogger): void {
    this.logger = logger;
  }

  /** Full rebuild of token_listings from current DB state: the row count, or -1 when a guard kept the old rows. */
  public async refresh(): Promise<number> {
    const r = await this.refreshOutcome();
    return r.outcome === "ok" ? (r.rows ?? 0) : -1;
  }

  /** {@link refresh} with the reason a guard held, for the refresher's record. */
  public async refreshOutcome(): Promise<ListingRefreshResult> {
    const since = Math.floor(Date.now() / 1000) - DAY;
    // Prefer hourly rollups. Falling back to swaps.windowStats scans millions
    // of rows synchronously and freezes the Nest API / event loop.
    const stats = await this.repos.pairHourly.rolling24h(since);
    // Materialize for /pairs / movers cold paths so they skip full pair_hourly
    // scans — and, since 2026-09-30, because the SQL rebuild below reads
    // pair_stats_24h: token_listings and pair_stats_24h therefore always
    // reflect the same window snapshot.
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
      return { outcome: "skipped-no-rate", rows: null };
    }

    if (this.rebuildMode === "in-process") {
      const rows = await this.refreshInProcess(ethUsd, stats);
      return rows < 0 ? { outcome: "refused-empty", rows: null } : { outcome: "ok", rows };
    }

    // SQL path (2026-09-30): the whole fold runs server-side in one statement
    // (listingRebuildSql.ts) — every pair quoted in a listed asset, no cap, no
    // ~1M-row transfer, no minutes-long loop on the indexer's event loop. USD
    // enters only through ethUsd (mark-price law: no token prices, no route
    // walk); the WETH decimals come from its tokens row exactly as the JS did.
    const quotes = this.listedQuotes.size > 0 ? [...this.listedQuotes] : [this.wnative];
    const wethDecimals = (await this.repos.tokens.get(this.wnative))?.decimals ?? 18;
    const startedAt = Date.now();
    const r = await this.repos.tokenListings.rebuild({
      wrappedNative: this.wnative,
      listedQuotes: quotes,
      excludeStableBases: this.excludeStableBases,
      stableAddresses: this.stableAddresses,
      stableSymbols: [...STABLE_SYMBOLS],
      ethUsd,
      minLiquidityUsd: this.minListingLiquidityUsd,
      wethDecimals,
      now: Math.floor(Date.now() / 1000),
    });
    // Guard #2 mirror: the statement already refuses to sweep when zero rows
    // come out of a nonempty market (structurally — the DELETE is gated on
    // EXISTS(fresh) OR empty market), so the table is untouched here; the
    // service reports it the same way the in-process path always has.
    if (r.rows === 0 && r.hadCandidates) {
      this.logger?.warn(
        "Listings rebuild produced zero rows from a nonempty market — refusing to wipe token_listings",
      );
      return { outcome: "refused-empty", rows: null };
    }
    this.logger?.info("Rebuilt token listings", {
      rows: r.rows,
      changed: r.changed,
      deleted: r.deleted,
      // The rate the statement recorded with the rows — readers convert native liquidity at it.
      ethUsd,
      durationMs: Date.now() - startedAt,
    });
    return { outcome: "ok", rows: r.rows };
  }

  /**
   * The pre-2026-09-30 in-process fold (rollback path; see
   * TOKEN_LISTING_REBUILD). S6–S13 exactly: capped candidate load, batch
   * token load, memo priming, the reference JS loop, guard #2, replaceAll.
   */
  private async refreshInProcess(
    ethUsd: number | null,
    stats: Map<string, PairWindowStats>,
  ): Promise<number> {
    const pairs = await this.listablePairs();
    const tokenAddrs = new Set<string>();
    for (const pair of pairs) {
      tokenAddrs.add(pair.token0);
      tokenAddrs.add(pair.token1);
    }
    const tokens = await this.repos.tokens.getMany([...tokenAddrs]);
    // The isListable filter reaches PriceService.isStablecoin, which keeps
    // its OWN memo and on a miss issues one SELECT per token — so this refresh
    // used to batch-load every token and then pay for them a second time, one
    // row at a time. Hand the batch over instead.
    this.price.primeTokens(tokens.values());

    const now = Math.floor(Date.now() / 1000);
    const rows = await legacyListingRows({
      pairs,
      tokens,
      stats,
      ethUsd,
      now,
      wnative: this.wnative,
      listedQuotes: this.listedQuotes,
      excludeStableBases: this.excludeStableBases,
      isStablecoin: (a) => this.price.isStablecoin(a),
      getToken: (a) => this.repos.tokens.get(a),
      minListingLiquidityUsd: this.minListingLiquidityUsd,
    });

    // Belt to the guard above: whatever future degradation zeroes out a
    // NONEMPTY market must also refuse the wipe — an empty write is only
    // legitimate when there are genuinely no pairs (fresh deployment).
    if (rows.length === 0 && pairs.length > 0) {
      this.logger?.warn(
        "Listings rebuild produced zero rows from a nonempty market — refusing to wipe token_listings",
      );
      return -1;
    }
    // The rate travels with the rows, as the SQL path's statement records it.
    await this.repos.tokenListings.replaceAll(rows, ethUsd);
    return rows.length;
  }

  /**
   * Every pool quoted in a listed asset (default: WETH), across the whole DB —
   * NOT just the most-recently-created ones. Limiting to recent pairs silently
   * dropped established tokens (and mispriced them from thin new pools).
   *
   * Rollback path only: the SQL rebuild reads pairs directly with no cap, so
   * the LIST_BY_QUOTE_LIMIT truncation (and its warning) exist only while
   * TOKEN_LISTING_REBUILD = "in-process". AnalyticsService.listablePairs (the
   * /pairs cold path) still uses listByQuote with the same cap — follow-up.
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

const LISTINGS_TASK = "token-listings";

/**
 * The token-listings task line for a rebuild that kept the old rows. Never a
 * count: a guard-held rebuild returns -1, which once rendered as "-1 listings".
 * Owner-ruling default copy.
 */
export function listingsHeldText(rec: ListingsRefreshRecord, error: string | null, nowMs: number): string {
  const what =
    rec.lastOutcome === "skipped-no-rate"
      ? "Rebuild guard held (no ETH/USD reference)"
      : rec.lastOutcome === "refused-empty"
        ? "Rebuild refused (zero rows from a nonempty market)"
        : `Rebuild failed${error ? `: ${error}` : ""}`;
  const streak = rec.consecutiveSkips > 1 ? ` · ${rec.consecutiveSkips}× in a row` : "";
  const kept =
    rec.lastOkAt !== null
      ? ` — screener keeps ${rec.rows !== null ? `${rec.rows.toLocaleString("en-US")} ` : ""}rows from ${fmtClock(rec.lastOkAt, nowMs)}`
      : " — screener keeps its last-good rows";
  return `${what}${streak}${kept}`;
}

/** Periodic refresh of token_listings so the screener stays current. */
export class TokenListingRefresher implements ILifecycle {
  private readonly logger: ILogger;
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | null = null;
  private stopped = false;
  /** The last rebuild's record; seeded once from dex_meta so a restart keeps the streak. */
  private state: ListingsRefreshRecord | null = null;
  private seeded = false;
  private readonly record: ChangeGatedRecord<ListingsRefreshRecord> | null;

  constructor(
    private readonly service: TokenListingService,
    private readonly intervalMs: number,
    logger: ILogger,
    private readonly tracker?: IBackfillTracker,
    /** dex_meta — where `listings:last_refresh` lives for the ops dashboard. */
    private readonly meta?: IMetaRepository,
  ) {
    this.logger = logger.child("token-listings");
    // The service is constructed bare (no logger in its signature); wire our
    // scoped logger in so its pair-cap truncation warning reaches the log.
    service.attachLogger(this.logger);
    this.record = meta
      ? new ChangeGatedRecord<ListingsRefreshRecord>(meta, LISTINGS_LAST_REFRESH_KEY, {
          onError: (err) =>
            this.logger.debug("Could not persist the listings refresh record", {
              error: err instanceof Error ? err.message : String(err),
            }),
        })
      : null;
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

  /** One rebuild: run it, update the task line, offer the record. Public for tests; the timer drives it. */
  public async runOnce(): Promise<void> {
    // Mutex: overlapping rebuilds must not stack under load.
    if (this.running) return;
    this.running = (async () => {
      if (!this.initialized) {
        this.tracker?.start(LISTINGS_TASK, null, "Building screener rows");
        this.initialized = true;
      }
      if (!this.seeded) await this.seed();
      let outcome: ListingsOutcome;
      let rows: number | null = null;
      let error: string | null = null;
      try {
        const r = await this.service.refreshOutcome();
        outcome = r.outcome;
        rows = r.rows;
        this.logger.debug("Refreshed token listings", { outcome, rows });
      } catch (err) {
        outcome = "error";
        error = err instanceof Error ? err.message : String(err);
        // stop() waits for this refresh; one that outlives the shutdown budget
        // meets the closed pool, which is a quiet stop, not a failed rebuild.
        if (this.stopped) this.logger.info("Token listing refresh failed", { error, stopping: true });
        else this.logger.error("Token listing refresh failed", { error });
      }
      const now = Date.now();
      const rec = nextListingsRecord(this.state, outcome, rows, now);
      this.state = rec;
      this.reportTask(rec, error, now);
      if (this.record) await this.record.offer(rec, now);
    })();
    try {
      await this.running;
    } finally {
      this.running = null;
    }
  }

  /** The last rebuild's record (null before the first run). */
  public lastRecord(): ListingsRefreshRecord | null {
    return this.state;
  }

  /**
   * One PK read at the first run: a restart in the middle of a skip streak
   * must not reset the streak or forget when the rows were last rebuilt.
   */
  private async seed(): Promise<void> {
    this.seeded = true;
    if (!this.meta) return;
    try {
      this.state = parseListingsRefreshRecord(await this.meta.get(LISTINGS_LAST_REFRESH_KEY));
    } catch {
      this.state = null;
    }
  }

  private reportTask(rec: ListingsRefreshRecord, error: string | null, nowMs: number): void {
    const t = this.tracker;
    if (!t) return;
    if (rec.lastOutcome === "ok") {
      t.complete(LISTINGS_TASK, `${(rec.rows ?? 0).toLocaleString("en-US")} listings`);
      return;
    }
    const detail = listingsHeldText(rec, error, nowMs);
    // The screener still serves rows from an earlier rebuild: the task stays complete.
    if (rec.lastOkAt !== null) {
      t.update(LISTINGS_TASK, { status: "complete", progressPercent: 100, detail });
    } else if (rec.lastOutcome === "error") {
      t.fail(LISTINGS_TASK, detail);
    } else {
      t.update(LISTINGS_TASK, { status: "pending", progressPercent: null, detail });
    }
  }
}
