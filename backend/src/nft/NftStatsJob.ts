import { Interface } from "ethers";

import type { IChainClient, ILifecycle, ILogger, ITokenRepository } from "../interfaces";
import type { IExplorerRepositories } from "../database/repositories/explorer";
import type { NftCollectionWindowStats, StoredNftSale } from "../types";

/** The four rolled-up windows: 1h / 24h / 7d / 30d. */
export const NFT_STATS_WINDOWS = [3600, 86400, 604800, 2592000] as const;

/** Meta keys for the chain-wide coverage counters (written each full pass). */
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
  /** Tick cadence (ms) — the HOT set (sales in the last hour) recomputes every tick. */
  readonly tickMs: number;
  /** Cold collections recompute at this cadence (ms). */
  readonly fullRecomputeMs: number;
  /** Max name/symbol resolutions per tick (bounded eth_call budget). */
  readonly metaBatch: number;
  /** Max sale rows fetched per (contract, window) for the wash detectors. */
  readonly washSaleCap: number;
}

/**
 * Recomputes nft_collection_stats for the four windows on a two-speed cadence:
 * every tick (60s) for collections with sales in the trailing hour, and a full
 * pass over every known sale contract every 10 minutes. Also maintains the
 * nft_collections registry row (name/symbol via the collection-meta path —
 * tokens table first, then a fail-soft name()/symbol() eth_call — plus
 * holder_count / lifetime_sales / last_activity_ts).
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
  private timer?: ReturnType<typeof setInterval>;
  private ticking = false;
  private lastFullRun = 0;

  constructor(
    private readonly repos: IExplorerRepositories,
    private readonly tokens: ITokenRepository,
    private readonly client: IChainClient | undefined,
    private readonly config: NftStatsJobConfig,
    logger: ILogger,
  ) {
    this.logger = logger.child("nft-stats");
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

  /** One recompute pass. Public so tests drive it directly. Re-entrancy-guarded. */
  public async tick(now = Math.floor(Date.now() / 1000)): Promise<void> {
    if (this.ticking) return; // previous tick still draining — never overlap
    this.ticking = true;
    try {
      const market = this.repos.nftMarket;
      const hot = await market.contractsWithSalesSince(now - 3600);
      let targets: string[];
      if (Date.now() - this.lastFullRun >= this.config.fullRecomputeMs) {
        targets = await market.saleContracts();
        this.lastFullRun = Date.now();
        // Chain-wide coverage counters, refreshed once per full pass and read
        // from meta by the API — the /nft header must never cost a page view
        // a 1.45M-row scan on the disk-bound box.
        const coverage = await market.globalSaleCoverage();
        await this.repos.meta.setNumber(META_NFT_SALES_TOTAL, coverage.total);
        await this.repos.meta.setNumber(META_NFT_SALES_ATTRIBUTED, coverage.attributed);
        await this.repos.meta.setNumber(META_NFT_COVERAGE_TS, now);
      } else {
        targets = hot;
      }
      for (const contract of targets) {
        await this.recompute(contract, now);
      }
      await this.resolvePendingMeta();
    } finally {
      this.ticking = false;
    }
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
