import { Interface } from "ethers";

import type { IChainClient, ILifecycle, ILogger, ITokenRepository } from "../interfaces";
import type { IExplorerRepositories } from "../database/repositories/explorer";
import type { NftCollectionWindowStats, StoredNftSale } from "../types";

/** The four rolled-up windows: 1h / 24h / 7d / 30d. */
export const NFT_STATS_WINDOWS = [3600, 86400, 604800, 2592000] as const;

/** Meta keys for the chain-wide coverage counters (written on each catalog refresh). */
export const META_NFT_SALES_TOTAL = "nftMarketSalesTotal";
export const META_NFT_SALES_ATTRIBUTED = "nftMarketSalesAttributed";
export const META_NFT_COVERAGE_TS = "nftMarketCoverageTs";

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
  /** Tick cadence (ms). Each tick recomputes exactly the collections whose figures moved. */
  readonly tickMs: number;
  /**
   * Catalog cadence (ms): the stalest-first contract list behind the cold
   * rotation, plus the chain-wide coverage counters. Both read the whole
   * tape, so this is hours, never minutes.
   */
  readonly catalogRefreshMs: number;
  /** Max name/symbol resolutions per tick (bounded eth_call budget). */
  readonly metaBatch: number;
  /** Max sale rows fetched per (contract, window) for the wash detectors. */
  readonly washSaleCap: number;
  /**
   * Collections the cold rotation refreshes per tick, stalest first: holder
   * drift (transfers move holders without a sale), listing floors, and any
   * window edge a restart slept through.
   */
  readonly coldBatch: number;
  /** A collection that gained only MINTS is recomputed at most this often (ms). */
  readonly mintRefreshMs: number;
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
   * While the explorer is in genuine distress the deferrable work (the
   * catalog read and the cold rotation) yields. The exact event-driven
   * recomputes keep running: they are a handful of index probes each.
   * Application wires the cross-pipeline thresholds (explorerLagGate.ts).
   */
  readonly lagGate?: NftStatsLagGate;
  /** Wall clock (ms) for the tick budget, mint throttle and catalog cadence. */
  readonly clock?: () => number;
}

/**
 * Recomputes nft_collection_stats for the four windows, EVENT-DRIVEN: a
 * collection's window figures move only when a trade row enters (new
 * 'sale'/'amm_swap' rows, found by block_number so late-landed rows count) or
 * leaves a window (a trade's ts crossing now - W), so each tick recomputes
 * exactly those collections. Mints move only the registry row and holders,
 * so a mint-only collection is throttled to {@link NftStatsJobConfig.mintRefreshMs}.
 * A small stalest-first cold rotation covers what no sale signals: holder
 * drift, listing floors, and edges crossed while the process was down.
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
 * Also maintains the nft_collections registry row (name/symbol via the
 * collection-meta path — tokens table first, then a fail-soft name()/symbol()
 * eth_call — plus holder_count / lifetime_sales / last_activity_ts).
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

  /** Collections owed a recompute, insertion-ordered (a Set: one entry each). */
  private readonly dirty = new Set<string>();
  /** Mint-only collections waiting out their throttle. */
  private readonly mintDeferred = new Set<string>();
  /** Last successful recompute per collection (clock ms) — the mint throttle. */
  private readonly lastRecomputeMs = new Map<string, number>();
  /** Highest nft_sales block already turned into dirty entries. */
  private lastSeenBlock?: number;
  /** `now` (unix s) through which window-edge crossings have been enqueued. */
  private lastEdgeTs?: number;
  /** Stalest-first contract list for the cold rotation, and the walk position. */
  private catalog: string[] = [];
  private catalogPos = 0;
  private lastCatalogMs = Number.NEGATIVE_INFINITY;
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
    this.timer = setInterval(() => {
      void this.tick().catch((err) => {
        this.logger.error("NFT stats tick failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }, this.config.tickMs);
    this.timer.unref?.();
  }

  public async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  /** Collections currently owed a recompute (ops/tests). */
  public pendingCount(): number {
    return this.dirty.size + this.mintDeferred.size;
  }

  /**
   * One tick: enqueue what moved, drain it under the budget, then spend any
   * budget left on the cold rotation. Public so tests drive it directly.
   * Re-entrancy-guarded; a tick that throws keeps its unfinished work queued.
   */
  public async tick(now = Math.floor(Date.now() / 1000)): Promise<void> {
    if (this.ticking) return; // previous tick still draining — never overlap
    this.ticking = true;
    try {
      await this.collectDirty(now);

      const deferrable = await this.deferrablePermitted();
      if (deferrable && this.clock() - this.lastCatalogMs >= this.config.catalogRefreshMs) {
        await this.refreshCatalog(now);
      }

      // The budget starts after the rare catalog read so one slow refresh can
      // never starve the exact work it shares a tick with.
      const started = this.clock();
      const overBudget = () => this.clock() - started >= this.config.tickBudgetMs;

      for (const contract of [...this.dirty]) {
        if (overBudget()) break;
        try {
          await this.recompute(contract, now);
          this.dirty.delete(contract);
        } catch (err) {
          // To the back of the queue: one poison collection can never wedge
          // the rest, and a store outage leaves every entry queued.
          this.dirty.delete(contract);
          this.dirty.add(contract);
          throw err;
        }
      }

      if (deferrable && this.dirty.size === 0) {
        for (let i = 0; i < this.config.coldBatch && this.catalog.length > 0; i++) {
          if (overBudget()) break;
          const contract = this.catalog[this.catalogPos % this.catalog.length];
          // Advance first: a collection that keeps failing is retried on the
          // next lap, never on every tick in front of everything else.
          this.catalogPos = (this.catalogPos + 1) % this.catalog.length;
          await this.recompute(contract, now);
        }
      }

      if (this.dirty.size > 0 && this.clock() - this.lastCarryLogMs >= 10 * 60_000) {
        this.lastCarryLogMs = this.clock();
        this.logger.info("NFT stats tick hit its budget — carrying work to the next tick", {
          carried: this.dirty.size,
          budgetMs: this.config.tickBudgetMs,
        });
      }
      await this.resolvePendingMeta();
    } finally {
      this.ticking = false;
    }
  }

  /**
   * Enqueue exactly the collections whose figures moved since the last tick.
   * The first tick after boot has no history, so it seeds the block watermark
   * and enqueues every collection with any row in the trailing day (both short
   * windows exact at once); longer edges crossed while the process was down
   * are the cold rotation's.
   */
  private async collectDirty(now: number): Promise<void> {
    const market = this.repos.nftMarket;
    if (this.lastSeenBlock === undefined || this.lastEdgeTs === undefined) {
      const seed = await market.maxSaleBlock();
      for (const c of await market.contractsWithSalesSince(now - 86_400)) this.dirty.add(c);
      this.lastSeenBlock = seed ?? 0;
      this.lastEdgeTs = now;
      return;
    }

    const above = await market.contractsWithSalesAboveBlock(this.lastSeenBlock);
    for (const c of above.trade) {
      this.dirty.add(c);
      this.mintDeferred.delete(c);
    }
    for (const c of above.mintOnly) {
      if (!this.dirty.has(c)) this.mintDeferred.add(c);
    }
    if (above.maxBlock !== null && above.maxBlock > this.lastSeenBlock) {
      this.lastSeenBlock = above.maxBlock;
    }

    // A trade with ts in [lastEdge - W, now - W) was inside window W at the
    // last tick and is outside it now (windows are ts >= now - W).
    if (now > this.lastEdgeTs) {
      for (const windowSec of NFT_STATS_WINDOWS) {
        const crossed = await market.contractsWithTradesInTsRange(
          this.lastEdgeTs - windowSec,
          now - windowSec,
        );
        for (const c of crossed) this.dirty.add(c);
      }
      this.lastEdgeTs = now;
    }

    const clockNow = this.clock();
    for (const c of [...this.mintDeferred]) {
      const last = this.lastRecomputeMs.get(c);
      if (last === undefined || clockNow - last >= this.config.mintRefreshMs) {
        this.mintDeferred.delete(c);
        this.dirty.add(c);
      }
    }
  }

  /**
   * The cold rotation's stalest-first list and the chain-wide coverage
   * counters the API reads from meta — the /nft header must never cost a page
   * view a whole-tape scan on the disk-bound box.
   */
  private async refreshCatalog(now: number): Promise<void> {
    const market = this.repos.nftMarket;
    this.catalog = await market.saleContractsByStaleness();
    this.catalogPos = 0;
    this.lastCatalogMs = this.clock();
    const coverage = await market.globalSaleCoverage();
    await this.repos.meta.setNumber(META_NFT_SALES_TOTAL, coverage.total);
    await this.repos.meta.setNumber(META_NFT_SALES_ATTRIBUTED, coverage.attributed);
    await this.repos.meta.setNumber(META_NFT_COVERAGE_TS, now);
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
      this.logger.info("NFT stats cold rotation paused — yielding disk to explorer catch-up", {
        explorerLag: lag,
      });
    } else if (!this.deferrableActive && lag <= gate.resumeAtBlocks) {
      this.deferrableActive = true;
      this.logger.info("NFT stats cold rotation resumed — explorer lag within budget", {
        explorerLag: lag,
      });
    }
    return this.deferrableActive;
  }

  /** Recompute all four windows + the collection row for one contract. */
  public async recompute(contract: string, now = Math.floor(Date.now() / 1000)): Promise<void> {
    const market = this.repos.nftMarket;
    const c = contract.toLowerCase();

    // Window-independent figures, computed once per contract.
    const holderDist = await market.holderDistribution(c);
    const listingFloor = await market.lowestListingNative(c);

    const statRows: NftCollectionWindowStats[] = [];
    for (const windowSec of NFT_STATS_WINDOWS) {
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

      statRows.push({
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
        holders: holderDist.holders,
        top10Share: holderDist.top10Share,
        washScore: wash.score,
        washReasons: JSON.stringify(wash.reasons),
        computedTs: now,
      });
    }
    await market.upsertCollectionStats(statRows);

    // Collection registry row. Earliest/latest activity from the tape itself.
    const lifetime = await market.lifetimeSaleCount(c);
    const firstSale = (await market.salesByContractSince(c, 0, 1))[0];
    const latest = (await market.salesByContract(c, 1))[0];
    await market.upsertCollection({
      contract: c,
      name: null, // resolved by resolvePendingMeta (COALESCE keeps existing)
      symbol: null,
      standard: latest?.standard ?? null,
      holderCount: holderDist.holders,
      lifetimeSales: lifetime,
      firstSaleTs: firstSale?.ts ?? null,
      lastActivityTs: latest?.ts ?? null,
      updatedTs: now,
      // The image job owns the cover; the upsert never writes this column.
      coverImage: null,
    });
    this.lastRecomputeMs.set(c, this.clock());
    // Whatever minted before this read is reflected now.
    this.mintDeferred.delete(c);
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
