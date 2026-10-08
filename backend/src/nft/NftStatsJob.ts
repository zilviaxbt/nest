import { Interface } from "ethers";

import type { IChainClient, ILifecycle, ILogger, ITokenRepository } from "../interfaces";
import { BackgroundWork } from "../lifecycle/BackgroundWork";
import type {
  IExplorerRepositories,
  NftHolderDistribution,
} from "../database/repositories/explorer";
import type { NftCollectionWindowStats, StoredNftSale } from "../types";

/** The four rolled-up windows: 1h / 24h / 7d / 30d. */
export const NFT_STATS_WINDOWS = [3600, 86400, 604800, 2592000] as const;

/**
 * Meta keys for the chain-wide coverage counters, written on each full
 * catalog refresh. META_NFT_COVERAGE_TS doubles as that refresh's persisted
 * cadence, so a restart never repeats the whole-tape reads early.
 */
export const META_NFT_SALES_TOTAL = "nftMarketSalesTotal";
export const META_NFT_SALES_ATTRIBUTED = "nftMarketSalesAttributed";
export const META_NFT_COVERAGE_TS = "nftMarketCoverageTs";

/**
 * Persisted change-detection watermarks: the highest nft_sales block and the
 * `now` through which window-edge crossings were taken. Written only when
 * both queues are empty, so everything at or below them is already in the
 * stored stats; a restart resumes from them (an edge crossed while the
 * process was down is still found) instead of guessing.
 */
export const META_NFT_STATS_BLOCK = "nftStatsLastSeenBlock";
export const META_NFT_STATS_EDGE_TS = "nftStatsLastEdgeTs";

/** A failed full catalog read is retried after this long, never every tick. */
const CATALOG_RETRY_MS = 30 * 60_000;
/** A failed boot (watermark read or first-run seed) is retried after this long. */
const INIT_RETRY_MS = 5 * 60_000;
/**
 * A collection that fails this many recomputes in a row is PARKED — its owed
 * work kept, retried after PARK_RETRY_MS, and the watermarks held while it
 * waits — so a stretch of acquire timeouts cannot silently discard an owed
 * window. Only after PARK_GIVE_UP_MS parked does it go (logged as an error)
 * to the rotation, which bounds how long one poison collection can hold the
 * watermarks back.
 */
const MAX_ATTEMPTS = 3;
const PARK_RETRY_MS = 30 * 60_000;
const PARK_GIVE_UP_MS = 24 * 3_600_000;
/** This many failures in a row ends a drain: the store, not one collection, is unwell. */
const MAX_CONSECUTIVE_FAILURES = 3;
/** Watermark persistence cadence (a lagging mark only re-enqueues a superset). */
const PERSIST_EVERY_MS = 5 * 60_000;
/**
 * A collection's holder refresh waits at least this many times its last
 * holder read's duration (and never less than holderRefreshMs), so no
 * collection spends more than ~0.1% of wall time on it. Measured 2026-10-02:
 * a typical holder read is ~40 ms (the 15-min floor rules), but Uniswap v4
 * Positions (2.78M tokens) is a 24.5 s whole-table scan — ~7h apart here,
 * not 96 times a day.
 */
const HOLDER_COST_FACTOR = 1_000;

/** Wash-detector weights; score = 1 - Π(1 - w) over the FIRED detectors. */
const WASH_WEIGHTS = {
  self_trade: 0.9,
  round_trip: 0.6,
  off_tape_price: 0.3,
  provenance_cycle: 0.5,
} as const;

export type WashReason = keyof typeof WASH_WEIGHTS;

/** name()/symbol() share the ERC-20 signatures (the collection-meta idiom). */
const ERC721_META = new Interface([
  "function name() view returns (string)",
  "function symbol() view returns (string)",
]);

export interface NftStatsJobConfig {
  /** Kill switch (EXPLORER_NFT_MARKET_ENABLED). */
  readonly enabled: boolean;
  /** Tick cadence (ms). Each tick recomputes exactly the figures that moved. */
  readonly tickMs: number;
  /**
   * Full catalog cadence (ms): the stalest-first list of EVERY tape contract
   * (registry rows missing first) behind the cold rotation, plus the
   * chain-wide coverage counters. Both read the whole tape, so this is hours,
   * never minutes; the cadence survives restarts (META_NFT_COVERAGE_TS).
   */
  readonly catalogRefreshMs: number;
  /** Max name/symbol resolutions per tick (bounded eth_call budget). */
  readonly metaBatch: number;
  /** Max sale rows fetched per (contract, window) for the wash detectors. */
  readonly washSaleCap: number;
  /**
   * Collections the cold rotation fully refreshes per tick, stalest first:
   * holder drift (transfers move holders without a sale), listing floors, and
   * rows a backfill landed BELOW the block watermark.
   */
  readonly coldBatch: number;
  /**
   * Per collection, the holder distribution (a GROUP BY over every token the
   * collection has) and mint-only activity refresh at most this often (ms) —
   * a floor, stretched for collections whose holder read is slow
   * (HOLDER_COST_FACTOR × its measured duration).
   */
  readonly holderRefreshMs: number;
  /** Wall-clock budget per tick (ms). Unfinished work carries over; nothing is dropped. */
  readonly tickBudgetMs: number;
}

/** Sticky-hysteresis lag gate for the deferrable work. */
export interface NftStatsLagGate {
  /** Explorer live lag in blocks; null = unknown, do not gate. */
  readonly probe: () => Promise<number | null>;
  /** Pause the deferrable work above this lag... */
  readonly yieldAboveBlocks: number;
  /** ...and resume it only at or below this one. */
  readonly resumeAtBlocks: number;
}

/** Optional collaborators, injectable for tests. */
export interface NftStatsJobOptions {
  /**
   * While the explorer is in genuine distress the deferrable work yields: the
   * slow queue (first-run seed, mint-only refreshes), throttled holder
   * refreshes, the full catalog and the cold rotation. The exact window
   * recomputes keep running. Application wires the cross-pipeline thresholds
   * (explorerLagGate.ts).
   */
  readonly lagGate?: NftStatsLagGate;
  /** Wall clock (ms) for the tick budget, throttles and retry timers. */
  readonly clock?: () => number;
}

/** What one queued recompute owes. */
interface Owed {
  /** Windows whose figures moved: all four for a new trade, one for an edge crossing. */
  windows: Set<number>;
  /** Refresh the registry row (lifetime sales, first/last activity, standard). */
  registry: boolean;
  /** Refresh holders now, ignoring the throttle. */
  holders: boolean;
}

function owedAll(holders: boolean): Owed {
  return { windows: new Set<number>(NFT_STATS_WINDOWS), registry: true, holders };
}

function mergeOwed(into: Owed, from: Owed): void {
  for (const w of from.windows) into.windows.add(w);
  into.registry = into.registry || from.registry;
  into.holders = into.holders || from.holders;
}

/**
 * Maintains nft_collection_stats (four windows per collection) and the
 * nft_collections registry row, EVENT-DRIVEN:
 *
 *   - a new trade row ('sale' | 'amm_swap') above the block watermark moves
 *     all four windows and the registry row — keyed on block, not ts, so a
 *     row a lagging normalizer lands with an old ts still counts;
 *   - a trade whose ts crosses now - W leaves window W: only that window is
 *     recomputed (windows are ts >= now - W);
 *   - mints move only the registry row and holders, so a mint-only
 *     collection refreshes at most every holderRefreshMs;
 *   - holders are carried from the stored rows between throttled refreshes;
 *   - a small stalest-first cold rotation covers what no tape signal does:
 *     holder drift, listing floors, rows a backfill landed below the mark.
 *
 * Exact window work drains first and is never gated; everything else is
 * deferrable and yields while the explorer is in distress.
 *
 * WHY (2026-10-02): the old shape was "hot set every tick, every contract
 * every 10 minutes". With 22k contracts and block-ordered reads that walked
 * idx_nft_sales_block across the whole tape (2.7s and 10.4s mean), one full
 * pass took about a week, the re-entrancy guard starved the hot set for its
 * whole length, and every restart began a new pass from the same end. The
 * /nft figures were 1.4 days to 3 weeks stale, collections first seen after
 * a pass began were missing, and the job held one heavy scan open on the
 * disk-bound box around the clock since 2026-09-03.
 *
 * Name/symbol come from the collection-meta path — tokens table first, then
 * a fail-soft name()/symbol() eth_call.
 *
 * Aggregation rules (design doc §6): sale figures count kind='sale' ONLY and
 * amm figures kind='amm_swap' — never blended; median via percentile_cont on
 * PG (manual on SQLite) inside the repository; floor precedence is lowest
 * active listing ('listing') else lowest priced sale in the window
 * ('last_sale') else NULL — floor_source ALWAYS labels the figure.
 *
 * Wash detectors v1 (per contract+window, over kind='sale' rows):
 *   #1 self_trade        — buyer == seller on any sale.
 *   #2 round_trip        — the same pair traded the same token in BOTH
 *                          directions inside the window.
 *   #4 off_tape_price    — a priced sale deviating > 5x MAD from the window
 *                          median (MAD 0 → detector cannot fire).
 *   #5 provenance_cycle  — a token returns to a prior owner within 10 sales.
 * Detector #3 (common funder) is DELIBERATELY out of Stage A — it needs the
 * funding-graph walk (address_relationships lineage) and ships with Stage B.
 * TODO(stage-b): add detector #3 with its own weight once the lineage query
 * is proven cheap enough to run inside this job's tick budget.
 */
export class NftStatsJob implements ILifecycle {
  private readonly logger: ILogger;
  private readonly lagGate?: NftStatsLagGate;
  private readonly clock: () => number;
  private timer?: ReturnType<typeof setInterval>;
  private ticking = false;
  /** The interval's ticks, for stop() to wait on. */
  private readonly background = new BackgroundWork();

  /** Exact window work (trades entering or leaving a window): drained first, never gated. */
  private readonly hot = new Map<string, Owed>();
  /** Deferrable work: the first-run seed and released mint-only refreshes. */
  private readonly slow = new Map<string, Owed>();
  /** Mint-only collections waiting out the holder throttle. */
  private readonly mintDeferred = new Set<string>();
  /** Failed recompute attempts per collection. */
  private readonly attempts = new Map<string, number>();
  /** Collections that failed MAX_ATTEMPTS in a row: their owed work, waiting out a back-off. */
  private readonly parked = new Map<string, { owed: Owed; hot: boolean; retryAt: number }>();
  /** First failure of a still-failing collection (clock ms) — the park give-up clock. */
  private readonly failingSince = new Map<string, number>();
  /** Last holder refresh per collection (clock ms) and what it cost (ms). */
  private readonly lastHolderMs = new Map<string, number>();
  private readonly holderCostMs = new Map<string, number>();

  private initialized = false;
  /** The first-run seed was taken in this process (never re-read after a later boot step fails). */
  private seeded = false;
  private initRetryAt = Number.NEGATIVE_INFINITY;
  private lastSeenBlock = 0;
  private lastEdgeTs = 0;
  private lastPersistMs = Number.NEGATIVE_INFINITY;
  /** Stalest-first rotation list and the walk position. */
  private catalog: string[] = [];
  private catalogPos = 0;
  /** Clock ms before which the full catalog is not attempted (failure back-off). */
  private catalogRetryAt = Number.NEGATIVE_INFINITY;
  /** When the full tape list was last read in this process (so a coverage-only retry skips it). */
  private catalogListedMs = Number.NEGATIVE_INFINITY;
  /** Sticky lag-gate state for the deferrable work. */
  private deferrableActive = true;
  private lastCarryLogMs = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly repos: IExplorerRepositories,
    private readonly tokens: ITokenRepository,
    private readonly client: IChainClient | undefined,
    private readonly config: NftStatsJobConfig,
    logger: ILogger,
    options: NftStatsJobOptions = {},
  ) {
    this.logger = logger.child("nft-stats");
    this.lagGate = options.lagGate;
    this.clock = options.clock ?? Date.now;
  }

  public async start(): Promise<void> {
    if (!this.config.enabled) return;
    this.background.reset();
    this.timer = setInterval(() => {
      this.background.run(() =>
        this.tick().catch((err) => {
          this.background.logFailure(this.logger, "error", "NFT stats tick failed", {
            error: err instanceof Error ? err.message : String(err),
          });
        }),
      );
    }, this.config.tickMs);
    this.timer.unref?.();
  }

  /**
   * Resolves once the tick in flight has ended: it finishes the collection
   * it is recomputing and stops there. The rest stays owed: the watermarks
   * persist only when the queues are empty, so the next boot finds it again.
   */
  public async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    await this.background.settle();
  }

  /** Collections currently owed work (ops/tests). */
  public pendingCount(): number {
    return this.hot.size + this.slow.size + this.mintDeferred.size + this.parked.size;
  }

  /**
   * One tick: enqueue what moved, drain the exact work, then (when the
   * explorer is healthy) the deferrable work and the cold rotation, all under
   * one wall-clock budget. Public so tests drive it directly.
   * Re-entrancy-guarded. A failing collection is logged and retried, never
   * allowed to stop the tick; only a failure reading the change signals
   * themselves rejects (nothing is lost then — the watermarks did not move).
   */
  public async tick(now = Math.floor(Date.now() / 1000)): Promise<void> {
    if (this.ticking) return; // previous tick still draining — never overlap
    this.ticking = true;
    try {
      if (!this.initialized) {
        if (this.clock() < this.initRetryAt) return;
        try {
          await this.init(now);
        } catch (err) {
          this.initRetryAt = this.clock() + INIT_RETRY_MS;
          throw err;
        }
      }
      this.releaseParked();
      await this.collectDirty(now);
      const deferrable = await this.deferrablePermitted();

      const started = this.clock();
      // Stopping ends the tick at the next collection, like a spent budget.
      const overBudget = () => this.background.stopping || this.clock() - started >= this.config.tickBudgetMs;
      // Exact work first — never behind the catalog's whole-tape reads.
      let healthy = await this.drain(this.hot, now, overBudget, deferrable);
      if (deferrable && !this.background.stopping) await this.maybeRefreshCatalog(now);
      if (healthy && deferrable) healthy = await this.drain(this.slow, now, overBudget, true);
      if (healthy && deferrable && this.hot.size === 0 && this.slow.size === 0) {
        await this.rotate(now, overBudget);
      }

      if (this.hot.size === 0 && this.slow.size === 0 && this.parked.size === 0) {
        await this.maybePersistWatermarks();
      }
      if (this.hot.size + this.slow.size > 0 && this.clock() - this.lastCarryLogMs >= 10 * 60_000) {
        this.lastCarryLogMs = this.clock();
        this.logger.info("NFT stats work carried to the next tick", {
          hot: this.hot.size,
          slow: this.slow.size,
          parked: this.parked.size,
          deferrable,
          budgetMs: this.config.tickBudgetMs,
        });
      }
      if (!this.background.stopping) await this.resolvePendingMeta();
    } finally {
      this.ticking = false;
    }
  }

  /**
   * Resume from the persisted watermarks, or — on a store this job has never
   * run against — seed every collection that traded inside the longest window
   * into the SLOW queue (deferrable, behind live trades). The seed is read at
   * most once per process, and a failed boot backs off INIT_RETRY_MS. The
   * rotation's boot list is the registry alone (cheap, and non-fatal: the
   * full catalog fills it on its own persisted cadence).
   */
  private async init(now: number): Promise<void> {
    const market = this.repos.nftMarket;
    if (!this.seeded) {
      const meta = this.repos.meta;
      const block = await meta.getNumber(META_NFT_STATS_BLOCK);
      const edge = await meta.getNumber(META_NFT_STATS_EDGE_TS);
      if (block !== undefined && edge !== undefined) {
        this.lastSeenBlock = block;
        this.lastEdgeTs = edge;
      } else {
        const seed = await market.maxSaleBlock();
        const longest = NFT_STATS_WINDOWS[NFT_STATS_WINDOWS.length - 1];
        const traded = await market.contractsWithTradesInTsRange(now - longest, now + 1);
        for (const c of traded) this.slow.set(c, owedAll(false));
        this.lastSeenBlock = seed ?? 0;
        this.lastEdgeTs = now;
      }
      this.seeded = true;
    }
    try {
      this.catalog = await market.collectionsByStaleness();
      this.catalogPos = 0;
    } catch (err) {
      this.logger.warn("NFT stats boot rotation list unavailable — waiting for the full catalog", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    this.initialized = true;
  }

  /** Parked collections whose back-off elapsed go back to their queue (or, after a day, to the rotation). */
  private releaseParked(): void {
    const clockNow = this.clock();
    for (const [contract, p] of [...this.parked]) {
      if (clockNow < p.retryAt) continue;
      this.parked.delete(contract);
      if (clockNow - (this.failingSince.get(contract) ?? clockNow) >= PARK_GIVE_UP_MS) {
        this.failingSince.delete(contract);
        this.logger.error("NFT stats gave up on a collection after a day of failures — left to the rotation", {
          contract,
        });
        continue;
      }
      this.enqueue(p.hot ? this.hot : this.slow, contract, p.owed);
    }
  }

  /** Enqueue exactly what moved since the last tick. */
  private async collectDirty(now: number): Promise<void> {
    const market = this.repos.nftMarket;
    const above = await market.contractsWithSalesAboveBlock(this.lastSeenBlock);
    for (const c of above.trade) {
      this.enqueue(this.hot, c, owedAll(false));
      this.mintDeferred.delete(c);
    }
    for (const c of above.mintOnly) {
      if (!this.hot.has(c)) this.mintDeferred.add(c);
    }
    if (above.maxBlock !== null && above.maxBlock > this.lastSeenBlock) {
      this.lastSeenBlock = above.maxBlock;
    }

    // A trade with ts in [lastEdge - W, now - W) was inside window W at the
    // last tick and is outside it now.
    if (now > this.lastEdgeTs) {
      for (const windowSec of NFT_STATS_WINDOWS) {
        const crossed = await market.contractsWithTradesInTsRange(
          this.lastEdgeTs - windowSec,
          now - windowSec,
        );
        for (const c of crossed) {
          this.enqueue(this.hot, c, {
            windows: new Set([windowSec]),
            registry: false,
            holders: false,
          });
        }
      }
      this.lastEdgeTs = now;
    }

    for (const c of [...this.mintDeferred]) {
      if (this.holdersDueFor(c)) {
        this.mintDeferred.delete(c);
        this.enqueue(this.slow, c, { windows: new Set(), registry: true, holders: false });
      }
    }
  }

  /** Throttled holder refresh: holderRefreshMs, stretched by the read's measured cost. */
  private holdersDueFor(contract: string): boolean {
    const last = this.lastHolderMs.get(contract);
    if (last === undefined) return true;
    const interval = Math.max(
      this.config.holderRefreshMs,
      (this.holderCostMs.get(contract) ?? 0) * HOLDER_COST_FACTOR,
    );
    return this.clock() - last >= interval;
  }

  private enqueue(queue: Map<string, Owed>, contract: string, owed: Owed): void {
    const existing = queue.get(contract);
    if (existing) mergeOwed(existing, owed);
    else queue.set(contract, owed);
  }

  /**
   * Drain one queue under the budget. A failed collection goes to the back
   * with its attempt counted, and is PARKED after MAX_ATTEMPTS (owed work
   * kept, watermarks held); MAX_CONSECUTIVE_FAILURES in a row ends the drain
   * and returns false (the store looks unwell — stop for this tick).
   */
  private async drain(
    queue: Map<string, Owed>,
    now: number,
    overBudget: () => boolean,
    deferrable: boolean,
  ): Promise<boolean> {
    let consecutive = 0;
    for (const contract of [...queue.keys()]) {
      if (overBudget()) return true;
      const owed = queue.get(contract);
      if (!owed) continue;
      queue.delete(contract);
      // One recompute serves both queues' claims on the same collection — but
      // only while deferrable work is allowed, or the slow claim would ride
      // the ungated path.
      if (queue === this.hot && deferrable) {
        const pending = this.slow.get(contract);
        if (pending) {
          mergeOwed(owed, pending);
          this.slow.delete(contract);
        }
      }
      // A parked claim rides along too: one success settles all of it.
      const parked = this.parked.get(contract);
      let wasHot = queue === this.hot;
      if (parked) {
        mergeOwed(owed, parked.owed);
        wasHot = wasHot || parked.hot;
        this.parked.delete(contract);
      }
      try {
        await this.recomputeOwed(contract, owed, now, deferrable);
        this.settle(contract);
        consecutive = 0;
      } catch (err) {
        consecutive += 1;
        if (!this.failingSince.has(contract)) this.failingSince.set(contract, this.clock());
        const n = (this.attempts.get(contract) ?? 0) + 1;
        const park = n >= MAX_ATTEMPTS;
        if (park) {
          this.attempts.delete(contract);
          this.parked.set(contract, { owed, hot: wasHot, retryAt: this.clock() + PARK_RETRY_MS });
        } else {
          this.attempts.set(contract, n);
          this.enqueue(queue, contract, owed);
        }
        this.background.logFailure(this.logger, "warn", "NFT stats recompute failed", {
          contract,
          attempt: n,
          parked: park,
          error: err instanceof Error ? err.message : String(err),
        });
        if (consecutive >= MAX_CONSECUTIVE_FAILURES) return false;
      }
    }
    return true;
  }

  /** A collection recomputed successfully: clear its failure bookkeeping. */
  private settle(contract: string): void {
    this.attempts.delete(contract);
    this.failingSince.delete(contract);
    this.parked.delete(contract);
  }

  /** Full refreshes for up to coldBatch collections, stalest first. */
  private async rotate(now: number, overBudget: () => boolean): Promise<void> {
    for (let i = 0; i < this.config.coldBatch && this.catalog.length > 0; i++) {
      if (overBudget()) return;
      const contract = this.catalog[this.catalogPos % this.catalog.length];
      // Advance first: a collection that keeps failing is retried on the
      // next lap, never in front of everything on every tick.
      this.catalogPos = (this.catalogPos + 1) % this.catalog.length;
      try {
        // Holders on the cost-aware throttle, not forced: a giant collection's
        // whole-table holder scan must not ride every lap.
        await this.recomputeOwed(contract, owedAll(false), now, true);
        // A full refresh covers anything a parked claim owed.
        this.settle(contract);
      } catch (err) {
        this.background.logFailure(this.logger, "warn", "NFT stats rotation recompute failed", {
          contract,
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }
    }
  }

  /**
   * The full catalog (every tape contract, stalest first) and the coverage
   * counters, on the persisted cadence. The retry timer is claimed BEFORE the
   * reads, so a failing read is retried after CATALOG_RETRY_MS, never every
   * tick; META_NFT_COVERAGE_TS moves only when the counters were written.
   */
  private async maybeRefreshCatalog(now: number): Promise<void> {
    if (this.clock() < this.catalogRetryAt) return;
    const meta = this.repos.meta;
    const last = await meta.getNumber(META_NFT_COVERAGE_TS);
    if (last !== undefined && (now - last) * 1000 < this.config.catalogRefreshMs) return;
    this.catalogRetryAt = this.clock() + CATALOG_RETRY_MS;
    try {
      const market = this.repos.nftMarket;
      // A retry after a coverage-only failure skips the list it already has.
      if (this.clock() - this.catalogListedMs >= this.config.catalogRefreshMs) {
        this.catalog = await market.saleContractsByStaleness();
        this.catalogPos = 0;
        this.catalogListedMs = this.clock();
      }
      const coverage = await market.globalSaleCoverage();
      await meta.setNumber(META_NFT_SALES_TOTAL, coverage.total);
      await meta.setNumber(META_NFT_SALES_ATTRIBUTED, coverage.attributed);
      await meta.setNumber(META_NFT_COVERAGE_TS, now);
    } catch (err) {
      this.logger.warn("NFT stats catalog refresh failed — retrying later", {
        retryInMs: CATALOG_RETRY_MS,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async maybePersistWatermarks(): Promise<void> {
    if (this.clock() - this.lastPersistMs < PERSIST_EVERY_MS) return;
    await this.repos.meta.setNumber(META_NFT_STATS_BLOCK, this.lastSeenBlock);
    await this.repos.meta.setNumber(META_NFT_STATS_EDGE_TS, this.lastEdgeTs);
    this.lastPersistMs = this.clock();
  }

  /**
   * Sticky gate for the deferrable work. Application passes the
   * cross-pipeline thresholds so routine explorer jitter never pauses it. A
   * failed probe keeps the last decision; no gate, or no picture, never gates.
   */
  private async deferrablePermitted(): Promise<boolean> {
    const gate = this.lagGate;
    if (!gate) return true;
    let lag: number | null;
    try {
      lag = await gate.probe();
    } catch {
      return this.deferrableActive;
    }
    if (lag === null) return true;
    if (this.deferrableActive && lag > gate.yieldAboveBlocks) {
      this.deferrableActive = false;
      this.logger.info("NFT stats deferrable work paused — yielding disk to explorer catch-up", {
        explorerLag: lag,
      });
    } else if (!this.deferrableActive && lag <= gate.resumeAtBlocks) {
      this.deferrableActive = true;
      this.logger.info("NFT stats deferrable work resumed — explorer lag within budget", {
        explorerLag: lag,
      });
    }
    return this.deferrableActive;
  }

  /** Full recompute of one collection: every window, holders, registry row. */
  public async recompute(contract: string, now = Math.floor(Date.now() / 1000)): Promise<void> {
    await this.recomputeOwed(contract, owedAll(true), now, true);
  }

  /**
   * Recompute what `owed` names. Windows not owed keep their stored figures
   * (and computed_ts); holders are carried from the stored rows unless a
   * refresh is forced or due (due only while deferrable work is allowed). A
   * collection missing any of its four rows gets everything.
   */
  private async recomputeOwed(
    contract: string,
    owed: Owed,
    now: number,
    deferrable: boolean,
  ): Promise<void> {
    const market = this.repos.nftMarket;
    const c = contract.toLowerCase();
    const prev = new Map((await market.statsForContract(c)).map((r) => [r.windowSec, r]));
    const complete = NFT_STATS_WINDOWS.every((w) => prev.has(w));
    const windows = complete ? owed.windows : new Set<number>(NFT_STATS_WINDOWS);

    const holdersDue = !complete || owed.holders || (deferrable && this.holdersDueFor(c));
    const carried = prev.get(NFT_STATS_WINDOWS[0]);
    let holders: NftHolderDistribution = {
      holders: carried?.holders ?? 0,
      top10Share: carried?.top10Share ?? null,
    };
    let holderCost: number | undefined;
    if (holdersDue) {
      const started = this.clock();
      holders = await market.holderDistribution(c);
      holderCost = this.clock() - started;
    }

    const listingFloor = windows.size > 0 ? await market.lowestListingNative(c) : null;
    const rows: NftCollectionWindowStats[] = [];
    for (const windowSec of NFT_STATS_WINDOWS) {
      if (windows.has(windowSec)) {
        rows.push(await this.windowStats(c, windowSec, now, listingFloor, holders));
      } else if (holdersDue) {
        // Figures (and their computed_ts) unchanged; only holders refreshed.
        rows.push({ ...prev.get(windowSec)!, holders: holders.holders, top10Share: holders.top10Share });
      }
    }
    if (rows.length > 0) await market.upsertCollectionStats(rows);

    if (!complete || owed.registry || holdersDue) {
      // Collection registry row. Earliest/latest activity from the tape itself.
      const lifetime = await market.lifetimeSaleCount(c);
      const firstSale = (await market.salesByContractSince(c, 0, 1))[0];
      const latest = (await market.salesByContract(c, 1))[0];
      await market.upsertCollection({
        contract: c,
        name: null, // resolved by resolvePendingMeta (COALESCE keeps existing)
        symbol: null,
        standard: latest?.standard ?? null,
        holderCount: holders.holders,
        lifetimeSales: lifetime,
        firstSaleTs: firstSale?.ts ?? null,
        lastActivityTs: latest?.ts ?? null,
        updatedTs: now,
        // The image job owns the cover; the upsert never writes this column.
        coverImage: null,
      });
    }

    // Throttle state only once the refreshed holders are stored: a failed
    // write must not hold the old figure for a whole stretched interval. A
    // fast (cache-warm) read only halves the remembered cost, so one lucky
    // read cannot collapse a giant collection's stretch.
    if (holderCost !== undefined) {
      this.lastHolderMs.set(c, this.clock());
      this.holderCostMs.set(c, Math.max(holderCost, (this.holderCostMs.get(c) ?? 0) / 2));
      this.mintDeferred.delete(c);
    }
  }

  /** One window's figures: aggregates, wash score, labelled floor. */
  private async windowStats(
    c: string,
    windowSec: number,
    now: number,
    listingFloor: number | null,
    holders: NftHolderDistribution,
  ): Promise<NftCollectionWindowStats> {
    const market = this.repos.nftMarket;
    const since = now - windowSec;
    const agg = await market.saleAggregates(c, since);
    const sales = await market.salesByContractSince(c, since, this.config.washSaleCap);
    const wash = detectWash(sales);

    // Floor precedence: active listing > lowest sale in window > nothing.
    let floorNative: number | null = null;
    let floorSource: NftCollectionWindowStats["floorSource"] = null;
    if (listingFloor !== null) {
      floorNative = listingFloor;
      floorSource = "listing";
    } else {
      const saleFloor = await market.lowestSaleNativeSince(c, since);
      if (saleFloor !== null) {
        floorNative = saleFloor;
        floorSource = "last_sale";
      }
    }

    return {
      contract: c,
      windowSec,
      saleCount: agg.saleCount,
      volumeNative: agg.volumeNative,
      ammCount: agg.ammCount,
      ammVolumeNative: agg.ammVolumeNative,
      uniqueBuyers: agg.uniqueBuyers,
      uniqueSellers: agg.uniqueSellers,
      medianNative: agg.medianNative,
      floorNative,
      floorSource,
      holders: holders.holders,
      top10Share: holders.top10Share,
      washScore: wash.score,
      washReasons: JSON.stringify(wash.reasons),
      computedTs: now,
    };
  }

  /**
   * Bounded name/symbol resolution for collections still missing metadata —
   * the existing collection-meta path: the indexed tokens table first (many
   * NFT contracts respond to the shared ERC-20 name/symbol), then a fail-soft
   * eth_call pair. A contract that yields nothing is stamped with "" so it is
   * checked once, not on every tick ("" serves as the checked-empty sentinel;
   * DTOs map it back to null).
   */
  private async resolvePendingMeta(): Promise<void> {
    const market = this.repos.nftMarket;
    const pending = await market.collectionsMissingMeta(this.config.metaBatch);
    for (const contract of pending) {
      const existing = await market.getCollection(contract);
      if (!existing) continue;
      let name: string | null = null;
      let symbol: string | null = null;
      const known = await this.tokens.get(contract);
      if (known) {
        name = known.name;
        symbol = known.symbol;
      } else if (this.client) {
        [name, symbol] = await Promise.all([
          this.readString(contract, "name"),
          this.readString(contract, "symbol"),
        ]);
      }
      await market.upsertCollection({
        ...existing,
        name: name ?? "",
        symbol: symbol ?? "",
      });
    }
  }

  private async readString(contract: string, fn: "name" | "symbol"): Promise<string | null> {
    if (!this.client) return null;
    try {
      const res = await this.client.call(contract, ERC721_META.encodeFunctionData(fn));
      const out = (ERC721_META.decodeFunctionResult(fn, res)[0] as string).trim();
      return out || null;
    } catch {
      return null;
    }
  }
}

/** Exact median of numbers (linear-interpolated midpoint on even counts). */
function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Wash detectors v1 over one window's kind='sale' rows (ordered ASC by the
 * caller's query). Pure so tests exercise each detector in isolation.
 */
export function detectWash(sales: StoredNftSale[]): { score: number; reasons: WashReason[] } {
  const reasons: WashReason[] = [];

  // #1 self-trade: buyer == seller.
  if (sales.some((s) => s.buyer === s.seller)) reasons.push("self_trade");

  // #2 round-trip: same pair, same token, both directions within the window.
  const directed = new Set(sales.map((s) => `${s.contract}|${s.tokenId}|${s.seller}>${s.buyer}`));
  const roundTrip = sales.some(
    (s) =>
      s.buyer !== s.seller &&
      directed.has(`${s.contract}|${s.tokenId}|${s.buyer}>${s.seller}`),
  );
  if (roundTrip) reasons.push("round_trip");

  // #4 off-tape price: > 5x MAD from the window median (MAD 0 → cannot fire).
  const prices = sales
    .filter((s) => s.priceNative !== null)
    .map((s) => s.priceNative as number);
  const med = median(prices);
  if (med !== null) {
    const mad = median(prices.map((p) => Math.abs(p - med)));
    if (mad !== null && mad > 0 && prices.some((p) => Math.abs(p - med) > 5 * mad)) {
      reasons.push("off_tape_price");
    }
  }

  // #5 provenance cycle: a buyer who was a SELLER within the token's prior 10
  // sales — the token returned to a previous owner.
  const byToken = new Map<string, StoredNftSale[]>();
  for (const s of sales) {
    const key = `${s.contract}|${s.tokenId}`;
    const list = byToken.get(key);
    if (list) list.push(s);
    else byToken.set(key, [s]);
  }
  let cycle = false;
  for (const seq of byToken.values()) {
    for (let i = 1; i < seq.length && !cycle; i++) {
      const from = Math.max(0, i - 10);
      for (let j = from; j < i; j++) {
        if (seq[j].seller === seq[i].buyer && seq[i].buyer !== seq[i].seller) {
          cycle = true;
          break;
        }
      }
    }
    if (cycle) break;
  }
  if (cycle) reasons.push("provenance_cycle");

  // TODO(stage-b): detector #3 (common funder) — deliberately out of Stage A.

  let keep = 1;
  for (const r of reasons) keep *= 1 - WASH_WEIGHTS[r];
  return { score: 1 - keep, reasons };
}
