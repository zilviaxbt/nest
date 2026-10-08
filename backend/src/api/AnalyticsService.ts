import type { IngestGapRow, IRepositories, PairWindowStats, TokenListingRow } from "../interfaces";
import { AUTOMATED_CRITERIA, DEMO_PIN_ROW, demoPinAddress } from "../services/automatedTrader";
import { computeDeployerHistory, deployerTier, DEPLOYER_SCORE_CRITERIA } from "../services/deployerScore";
import {
  LAUNCH_RECEIPT_CRITERIA,
  launchDetectionLatencySec,
  launchDetectionStats,
  type LaunchDetectionStats,
} from "../services/launchReceipts";
import { PERSISTED_CANDLE_INTERVALS } from "../database/repositories/CandleRepository";
import {
  allLaunchpads,
  byLaunchEventFactory,
  byPoolFactory,
  bySlug,
  type LaunchpadEntry,
  type LaunchpadKind,
  type LaunchpadStatus,
} from "../launchpads/registry";
import type { PriceService } from "../pricing";
import type {
  Candle,
  DexConfig,
  LaunchConfig,
  Pair,
  PairVersion,
  Swap,
  Token,
  TraderPnlRow,
} from "../types";
import { rawToNumber } from "../utils";
import { owedThroughBlock, reservesConfirmed } from "./pairReserveGate";
import { canonicalPairVersions, pairDtoVersion } from "./pairVersions";

const DAY = 86400;

/** Signed difference of two raw (base-unit) integer amounts, as a string. */
function sub(a: string, b: string): string {
  return (BigInt(a) - BigInt(b)).toString();
}

/**
 * Drop the impossible/garbage tail of a 24h price change. A single dust-priced
 * swap can set a bucket's open to a near-zero value, yielding fake changes of
 * hundreds of thousands of percent. Anything beyond this band is treated as bad
 * data (shown as "—") rather than a fabricated number.
 */
function sanitizeChange(change: number | null | undefined): number | null {
  if (change === null || change === undefined || !Number.isFinite(change)) return null;
  if (change <= -0.999) return null; // <= -100% is impossible for a spot price
  if (change > 30) return null; // > 3,000% in 24h ⇒ almost always a poisoned open price
  return change;
}

/**
 * Remove poisoned OHLC points so charts render on a sane scale. Buckets whose
 * open/close are wildly off the series median (e.g. a bad USD price from the old
 * ETH/USD bug) are dropped; per-bucket wick spikes are clamped to the body.
 */
function sanitizeCandles(candles: Candle[]): Candle[] {
  if (candles.length === 0) return candles;
  const closes = candles
    .map((c) => c.close)
    .filter((v) => Number.isFinite(v) && v > 0)
    .sort((a, b) => a - b);
  if (closes.length === 0) return [];
  const median = closes[Math.floor(closes.length / 2)];
  const BAND = 50; // drop buckets whose body is >50x off the median
  const INTRABAR = 12; // clamp a single bucket's wick to 12x its body
  const lo = median / BAND;
  const hi = median * BAND;

  const out: Candle[] = [];
  for (const c of candles) {
    const open = c.open;
    const close = c.close;
    if (!Number.isFinite(open) || !Number.isFinite(close) || open <= 0 || close <= 0) continue;
    if (open < lo || open > hi || close < lo || close > hi) continue;

    const bodyHigh = Math.max(open, close);
    const bodyLow = Math.min(open, close);
    let high = Number.isFinite(c.high) && c.high >= bodyHigh ? c.high : bodyHigh;
    let low = Number.isFinite(c.low) && c.low > 0 && c.low <= bodyLow ? c.low : bodyLow;
    high = Math.min(high, bodyHigh * INTRABAR);
    low = Math.max(low, bodyLow / INTRABAR);

    out.push({ time: c.time, open, high, low, close, volume: Number.isFinite(c.volume) ? c.volume : 0 });
  }
  return out;
}

/** Ordered interval preference for per-token candle-close resolution. */
const CANDLE_CLOSE_INTERVALS = [3600, 300, 86400, 60] as const;

/** A single close-price point (unix seconds + close), matching the frontend GeckoOhlcvPoint. */
export interface CandleClosePoint {
  t: number;
  close: number;
}

/**
 * Reject a candle close that can't be the token's real USD price. Nest stores
 * mixed quote units, so when a live spot is known we keep only closes within a
 * tight band of it; otherwise we drop absurdly large values.
 */
function saneCloseForSpot(close: number, spotUsd: number | null): number | null {
  if (!(close > 0) || !Number.isFinite(close)) return null;
  if (spotUsd != null && spotUsd > 0) {
    if (close > spotUsd * 4 || close < spotUsd / 4) return null;
  } else if (close > 1_000_000) {
    return null;
  }
  return close;
}

function medianOf(nums: number[]): number | null {
  if (nums.length === 0) return null;
  const s = [...nums].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

/** Prefer series whose median close is closest to live spot (and has enough points). */
function scoreCloseSeries(
  series: CandleClosePoint[],
  spotUsd: number | null,
  isWethPair: boolean,
): number {
  if (series.length < 2) return -1;
  const med = medianOf(series.map((c) => c.close));
  if (med == null || !(med > 0)) return -1;
  let proximity = 1;
  if (spotUsd != null && spotUsd > 0) {
    const ratio = med / spotUsd;
    if (ratio > 4 || ratio < 1 / 4) return -1;
    proximity = 1 / (1 + Math.abs(Math.log(ratio)));
  }
  return series.length * proximity * (isWethPair ? 1.35 : 1);
}

export interface TokenDTO {
  address: string;
  symbol: string;
  name: string;
  decimals: number;
  /** On-chain logo URL when available (NOXA `logo()`). */
  logoUrl: string | null;
}

export interface PairDTO {
  address: string;
  factory: string;
  createdBlock: number;
  /** AMM family — v2 constant-product, v3 concentrated, or v4 singleton
   * (v4 addresses are SYNTHETIC PoolId prefixes: no contract behind them, so
   * frontends must never offer add-liquidity/contract calls against them). */
  version: "v2" | "v3" | "v4";
  /**
   * Swap fee in hundredths of a basis point (500 = 0.05%, 3000 = 0.30%,
   * 10000 = 1%). 3000 for every v2 pair; read from the pool for v3, where two
   * pools for the same token pair routinely charge different tiers.
   *
   * Null when the pool predates this being recorded — it fills in the next time
   * the pool's state is refreshed. Consumers must not substitute a default: for
   * v3 this value also selects which pool a mint targets.
   */
  feeTier: number | null;
  base: TokenDTO;
  quote: TokenDTO;
  reserveBase: number;
  reserveQuote: number;
  priceNative: number | null;
  priceUsd: number | null;
  /** Fully-diluted market cap of the base token (price × total supply), USD. */
  marketCapUsd: number | null;
  liquidityUsd: number | null;
  liquidityNative: number | null;
  volume24hUsd: number;
  volume24hNative: number;
  txns24h: number;
  priceChange24h: number | null;
  lastTs: number;
}

export interface TokenStatsDTO extends TokenDTO {
  priceNative: number | null;
  priceUsd: number | null;
  /** Fully-diluted market cap (price × total supply), USD. */
  marketCapUsd: number | null;
  liquidityUsd: number | null;
  volume24hUsd: number;
  volume24hNative: number;
  priceChange24h: number | null;
  pairs: number;
}

/** One row per token — aggregates all listable WETH pools for that token. */
export interface ListedTokenDTO extends TokenStatsDTO {
  quote: TokenDTO;
  /** Deepest listable pool (used for detail links / charts). */
  primaryPool: string;
  txns24h: number;
  /** Most recent activity across the token's listable pools. */
  lastTs: number;
}

/** A trade in display-friendly, base/quote-resolved form. */
export interface TradeDTO {
  block: number;
  ts: number;
  txHash: string;
  logIndex: number;
  sender: string;
  recipient: string;
  side: "buy" | "sell";
  pair: string;
  base: TokenDTO;
  quote: TokenDTO;
  /** Signed base amount (negative = left the pool, i.e. a buy). */
  baseAmount: number;
  quoteAmount: number;
  priceUsd: number | null;
  amountUsd: number | null;
}

/** Rolling-window buy/sell breakdown for a pair (DexScreener-style activity bars). */
export interface PairActivityDTO {
  windowSec: number;
  buys: number;
  sells: number;
  buyVolumeUsd: number;
  sellVolumeUsd: number;
  buyers: number;
  sellers: number;
  /** Estimated pool age in seconds (from created block vs chain head). */
  poolAgeSec: number | null;
}

/** Stats for a single rolling window (DexScreener-style m5/h1/h6/h24 cell). */
export interface WindowStatsDTO {
  volumeUsd: number;
  volumeNative: number;
  txns: number;
  buys: number;
  sells: number;
  buyVolumeUsd: number;
  sellVolumeUsd: number;
  /** Unique trading wallets in the window (approx: swap recipient/sender). */
  makers: number;
  /** Fractional price change over the window (0.05 = +5%), null if unknown. */
  priceChange: number | null;
}

/** DexScreener-shaped multi-window stats for a pair. */
export interface PairStatsDTO {
  pair: string;
  priceUsd: number | null;
  priceNative: number | null;
  windows: {
    m5: WindowStatsDTO;
    h1: WindowStatsDTO;
    h6: WindowStatsDTO;
    h24: WindowStatsDTO;
  };
  lastTs: number;
}

/** The rolling windows we expose, longest last. Nested, so one 24h scan fills all. */
const STAT_WINDOWS = [
  { key: "m5", sec: 300 },
  { key: "h1", sec: 3600 },
  { key: "h6", sec: 21600 },
  { key: "h24", sec: 86400 },
] as const;

/** A launchpad launch enriched with live pool pricing + graduation progress. */
export interface LaunchDTO {
  token: string;
  deployer: string;
  pool: string;
  pairToken: string;
  block: number;
  ts: number;
  txHash: string;
  symbol: string;
  name: string;
  decimals: number;
  /** Token logo when known — pad tokens carry theirs on-chain (LaunchLogoJob). */
  logoUrl: string | null;
  priceUsd: number | null;
  marketCapUsd: number | null;
  liquidityUsd: number | null;
  volume24hUsd: number;
  /** Raw initial buy amount from the launch event ("0" for synthesized rows). */
  initialBuyAmount: string;
  /** Native (WETH) currently in the pool — drives graduation progress. */
  nativeInPool: number | null;
  graduationTarget: number;
  /** 0..100, or null when the pool's native reserve is unknown. */
  graduationProgress: number | null;
  status: "ongoing" | "finished";
  launchpadUrl: string;
  /** Launchpad slug from the registry ("noxa", "pons", …; "unknown" if unattributed). */
  source: string;
  /** Human-readable pad name matching `source`. */
  launchpadName: string;
  /**
   * The deployer's PRIOR track record (this launch excluded) and its tier —
   * services/deployerScore.ts. `launches`..`collapsed` count JUDGED outcomes
   * only (buckets always sum to `launches`); `totalPrior` is how many prior
   * tokens are old enough to judge or already collapsed (the denominator a
   * complete record must reach — the tier is provisional until
   * launches ≥ totalPrior); `rawPrior` is every prior launch at any age.
   * Null only when the deployer is unknown ("").
   */
  deployerHistory: {
    tier: "first-launch" | "established" | "mixed" | "high-risk";
    launches: number;
    active: number;
    inactive: number;
    collapsed: number;
    totalPrior: number;
    rawPrior: number;
  } | null;
  /**
   * Whole seconds from the launch block to our first write of this row — the
   * detection receipt (services/launchReceipts.ts). Null when the row predates
   * receipts, when the clock disagrees, or when the row was a catch-up write
   * rather than a live detection. Never backfilled or estimated.
   */
  indexLatencySec: number | null;
}

/** Per-pad row in the launchpad status listing. */
export interface LaunchpadStatusPadDTO {
  slug: string;
  name: string;
  kind: LaunchpadKind;
  status: LaunchpadStatus;
  url: string | null;
  count24h: number;
  countTotal: number;
}

/** Pseudo-entry for launches whose factory matches nothing in the registry. */
const UNKNOWN_PAD: LaunchpadEntry = {
  slug: "unknown",
  name: "Unknown",
  url: null,
  kind: "instant-pool",
  status: "active",
  poolFactories: [],
  entryContracts: [],
  launchEventFactories: [],
};

const INTERVALS: Record<string, number> = {
  "1m": 60,
  "5m": 300,
  "15m": 900,
  "1h": 3600,
  "4h": 14400,
  "1d": 86400,
};

/** One listable-pairs read, with the ingest-gap ledger read just before it (see AnalyticsService.sharedListable). */
interface ListableRead {
  readonly pairs: readonly Pair[];
  /**
   * Every unresolved ingest gap, read before `pairs`, or the error that read
   * failed with. Only a confirmed build uses it, so only a confirmed build
   * fails on that error.
   */
  readonly owed: readonly IngestGapRow[] | Error;
}

/**
 * Read/query layer for the API. Composes repositories + PriceService into the
 * DTOs the frontend consumes. Kept separate from HTTP concerns so the same logic
 * can later back a WebSocket feed or GraphQL.
 */
export class AnalyticsService {
  private readonly wnative: string;
  private readonly minMcapLiquidityUsd: number;
  private readonly maxMcapUsd: number;
  private readonly listedQuotes: Set<string>;
  private readonly excludeStableBases: boolean;
  private readonly minListingLiquidityUsd: number;

  // Short-lived cache of the rolling 24h window stats. The underlying query scans
  // the full swap table (millions of rows on a fast chain), so recomputing it on
  // every request would be wasteful; a few seconds of staleness is fine here.
  private dayStatsCache: { at: number; stats: Map<string, PairWindowStats> } | undefined;
  private readonly dayStatsTtlMs = 5000;

  // Per-pair multi-window stats cache. The pair page polls this on an interval and
  // popular pairs are viewed by many users at once, so a few seconds of staleness
  // collapses a stampede of identical requests into one SQL aggregation per pair.
  private readonly pairStatsCache = new Map<string, { at: number; value: PairStatsDTO }>();
  private readonly pairActivityCache = new Map<string, { at: number; value: PairActivityDTO }>();
  private readonly pairStatsTtlMs = 5000;
  private readonly pairStatsCacheMax = 2000;

  // The pairs list rebuilds ~200 price-enriched DTOs per call (sort + slice), so
  // cache each (sort, limit) result briefly to collapse repeated/concurrent polls.
  private readonly pairsListCache = new Map<string, { at: number; value: PairDTO[] }>();
  private readonly pairsListTtlMs = 5000;
  /** Keys with an in-flight background refresh (single-flight, see `pairs()`). */
  private readonly pairsListRefreshing = new Set<string>();
  /** Cold-start single-flight so parallel /gainers+/losers share one pairs(500). */
  private readonly pairsListInflight = new Map<string, Promise<PairDTO[]>>();
  /**
   * The listable-pairs read in flight, if any. Every pairs() build starts with
   * that read: every pair quoted in a listed asset (up to 500k rows on
   * production) plus a batched token read for the stablecoin check, after the
   * owed ranges the confirmed gate needs (see readListable). It is the
   * largest read in a build; a whole cold GET /pairs?sort=liquidity&limit=50
   * took 16 s on production on 2026-10-07. Builds that overlap the read share
   * it rather than each issuing their own, and a version filter is applied to
   * the shared list in memory.
   *
   * The entry ends when the read settles, so the next build reads again.
   * Sharing therefore adds no staleness, and the list is held no longer than
   * the builds using it (nest-api restarts at 1000 MB).
   */
  private listableInflight: Promise<ListableRead> | undefined;

  // Per-query search cache. Typeahead re-fires the same normalized query from
  // many clients at once; a few seconds of staleness collapses those into one
  // candidate scan + rollup read.
  private readonly searchCache = new Map<
    string,
    { at: number; value: { tokens: TokenStatsDTO[]; pairs: PairDTO[] } }
  >();
  private readonly searchCacheTtlMs = 10_000;
  private readonly searchCacheMax = 500;

  constructor(
    private readonly repos: IRepositories,
    private readonly price: PriceService,
    dex: DexConfig,
    private readonly launchCfg: LaunchConfig,
  ) {
    this.wnative = dex.wrappedNative.toLowerCase();
    this.minMcapLiquidityUsd = dex.minMarketCapLiquidityUsd;
    this.maxMcapUsd = dex.maxMarketCapUsd;
    this.listedQuotes = new Set(dex.listedQuotes.map((q) => q.toLowerCase()));
    this.excludeStableBases = dex.excludeStableBases;
    this.minListingLiquidityUsd = dex.minListingLiquidityUsd;
  }

  /**
   * Whether a pair should appear in screener listings. By default only
   * TOKEN/WETH markets are shown and stablecoin-based pairs are hidden. This
   * affects listings only — pricing still routes through every pool.
   */
  private async isListable(pair: Pair): Promise<boolean> {
    if (this.listedQuotes.size > 0 && !this.listedQuotes.has(this.quoteToken(pair))) return false;
    if (this.excludeStableBases && (await this.price.isStablecoin(this.baseToken(pair)))) return false;
    return true;
  }

  /**
   * All pools quoted in a listed asset (default WETH), across the whole DB and
   * filtered to the listable set. Scanning only recently-created pairs dropped
   * established tokens and mispriced them from thin new pools.
   */
  private async listablePairs(): Promise<Pair[]> {
    const quotes = this.listedQuotes.size > 0 ? [...this.listedQuotes] : [this.wnative];
    const seen = new Set<string>();
    const candidates: Pair[] = [];
    for (const quote of quotes) {
      for (const pair of await this.repos.pairs.listByQuote(quote)) {
        if (seen.has(pair.address)) continue;
        seen.add(pair.address);
        candidates.push(pair);
      }
    }

    // Batch-load every base token BEFORE filtering. isListable -> isStablecoin
    // -> PriceService.tokenMeta falls back to a single-row SELECT per token on a
    // memo miss; filtering inline meant ~88k sequential round trips and was the
    // entirety of the 49s cold /api/pairs rebuild. One getMany replaces them.
    if (this.excludeStableBases && candidates.length > 0) {
      const bases = new Set(candidates.map((p) => this.baseToken(p)));
      this.price.primeTokens((await this.repos.tokens.getMany([...bases])).values());
    }

    const out: Pair[] = [];
    for (const pair of candidates) {
      if (await this.isListable(pair)) out.push(pair);
    }
    return out;
  }

  /**
   * {@link listablePairs} with the owed ranges read first, shared by every
   * build that overlaps the read (see {@link listableInflight}). Read-only,
   * because several builds may hold the same array: each one sorts its own
   * copy.
   */
  private sharedListable(): Promise<ListableRead> {
    if (this.listableInflight) return this.listableInflight;
    const pending: Promise<ListableRead> = this.readListable().finally(() => {
      if (this.listableInflight === pending) this.listableInflight = undefined;
    });
    this.listableInflight = pending;
    return pending;
  }

  /**
   * The ledger first, then the pools, for the confirmed gate. GapReplayer
   * deletes a range only after its replay is flushed, so a range missing from
   * this read is already in the pool read after it. Read the other way round,
   * a range whose replay finished between the two reads was gone from the
   * ledger while the pool read still held its pools' pre-replay reserves, and
   * the confirmed list ranked a drained pool at WETH it no longer held. A
   * build that joins this read in flight could not read the ledger before it
   * at all, so every read takes it: about 1,300 rows on production on
   * 2026-10-07.
   */
  private async readListable(): Promise<ListableRead> {
    let owed: readonly IngestGapRow[] | Error;
    try {
      owed = await this.repos.ingestGaps.listAll();
    } catch (err) {
      owed = err instanceof Error ? err : new Error(String(err));
    }
    return { pairs: await this.listablePairs(), owed };
  }

  private now(): number {
    return Math.floor(Date.now() / 1000);
  }

  /** Rolling 24h per-pair stats — prefers materialized snapshot from listing refresh. */
  private async dayStats(): Promise<Map<string, PairWindowStats>> {
    const now = Date.now();
    if (this.dayStatsCache && now - this.dayStatsCache.at < this.dayStatsTtlMs) {
      return this.dayStatsCache.stats;
    }

    // Prefer the snapshot TokenListingRefresher writes — avoids dual full
    // pair_hourly scans on every /pairs / movers cold path.
    const materialized = await this.repos.pairHourly.materialized24h();
    if (materialized.size > 0) {
      this.dayStatsCache = { at: now, stats: materialized };
      return materialized;
    }

    const since = this.now() - DAY;
    const stats = await this.repos.pairHourly.rolling24h(since);
    this.dayStatsCache = { at: now, stats };
    return stats;
  }

  private async tokenDTO(address: string): Promise<TokenDTO> {
    return this.toTokenDTO(address, await this.repos.tokens.get(address));
  }

  /** Shape an already-loaded (or missing) token row, for batched callers. */
  private toTokenDTO(address: string, token: Token | undefined): TokenDTO {
    const logoUrl = token?.logoUrl?.trim();
    return {
      address,
      symbol: token?.symbol ?? address.slice(0, 8),
      name: token?.name ?? address,
      decimals: token?.decimals ?? 18,
      logoUrl: logoUrl || null,
    };
  }

  /** Distinct pools for a set of addresses — one batched read, not per row. */
  private async pairsByAddress(addresses: string[]): Promise<Map<string, Pair>> {
    return await this.repos.pairs.getMany([...new Set(addresses.map((a) => a.toLowerCase()))]);
  }

  /** Both sides of every pair in one token read (base/quote are token0/token1). */
  private async tokensForPairs(pairs: Iterable<Pair>): Promise<Map<string, Token>> {
    const addrs = new Set<string>();
    for (const p of pairs) {
      addrs.add(p.token0);
      addrs.add(p.token1);
    }
    return await this.repos.tokens.getMany([...addrs]);
  }

  /** The non-native side of a pair is the "base" token being priced. */
  private baseToken(pair: Pair): string {
    if (pair.token1 === this.wnative) return pair.token0;
    if (pair.token0 === this.wnative) return pair.token1;
    return pair.token0;
  }

  private quoteToken(pair: Pair): string {
    return this.baseToken(pair) === pair.token0 ? pair.token1 : pair.token0;
  }

  /**
   * Fully-diluted market cap = current USD price × total supply. We report FDV
   * (rather than circulating) because on-chain data can't reliably distinguish
   * locked/burned supply; this mirrors how most DEX screeners show "Mkt Cap".
   */
  private async marketCapUsd(address: string, priceUsd: number | null): Promise<number | null> {
    if (priceUsd === null || priceUsd <= 0) return null;
    const token = await this.repos.tokens.get(address);
    if (!token || !token.totalSupply || token.totalSupply === "0") return null;
    const supply = rawToNumber(token.totalSupply, token.decimals);
    if (!Number.isFinite(supply) || supply <= 0) return null;
    // A market cap is only meaningful if the price behind it comes from a pool
    // with real liquidity; otherwise a near-empty pool yields a huge phantom cap.
    if (this.minMcapLiquidityUsd > 0 && await this.deepestPoolLiquidityUsd(address) < this.minMcapLiquidityUsd) {
      return null;
    }
    return this.plausibleMarketCap(priceUsd * supply);
  }

  /**
   * Suppress a market cap past the configured ceiling. A token can declare an
   * absurd supply on-chain (see `DexConfig.maxMarketCapUsd`), and the resulting
   * FDV is arithmetically correct but economically meaningless — reporting null
   * keeps it out of market-cap sorts instead of parking it at rank 1.
   */
  private plausibleMarketCap(value: number): number | null {
    if (!Number.isFinite(value) || value <= 0) return null;
    if (this.maxMcapUsd > 0 && value > this.maxMcapUsd) return null;
    return value;
  }

  /** USD liquidity of the token's single deepest pool (0 if none/unpriced). */
  private async deepestPoolLiquidityUsd(address: string): Promise<number> {
    let deepest = 0;
    for (const p of await this.repos.pairs.listByToken(address)) {
      const usd = (await this.price.pairLiquidity(p)).usd ?? 0;
      if (usd > deepest) deepest = usd;
    }
    return deepest;
  }

  private async buildPairDTO(
    pair: Pair,
    stats?: PairWindowStats,
    opts?: {
      ethUsd?: number | null;
      tokens?: Map<string, Token>;
    },
  ): Promise<PairDTO> {
    const base = this.baseToken(pair);
    const quote = this.quoteToken(pair);
    const tokenMap = opts?.tokens;
    const baseTok = tokenMap?.get(base) ?? (await this.repos.tokens.get(base));
    const quoteTok = tokenMap?.get(quote) ?? (await this.repos.tokens.get(quote));
    const baseDto: TokenDTO = {
      address: base,
      symbol: baseTok?.symbol ?? base.slice(0, 8),
      name: baseTok?.name ?? base,
      decimals: baseTok?.decimals ?? 18,
      logoUrl: baseTok?.logoUrl?.trim() || null,
    };
    const quoteDto: TokenDTO = {
      address: quote,
      symbol: quoteTok?.symbol ?? quote.slice(0, 8),
      name: quoteTok?.name ?? quote,
      decimals: quoteTok?.decimals ?? 18,
      logoUrl: quoteTok?.logoUrl?.trim() || null,
    };

    const reserveBase =
      base === pair.token0
        ? rawToNumber(pair.reserve0, baseDto.decimals)
        : rawToNumber(pair.reserve1, baseDto.decimals);
    const reserveQuote =
      quote === pair.token0
        ? rawToNumber(pair.reserve0, quoteDto.decimals)
        : rawToNumber(pair.reserve1, quoteDto.decimals);

    const liq = await this.price.pairLiquidity(pair);
    const ethUsd = opts?.ethUsd !== undefined ? opts.ethUsd : await this.price.getNativeUsd();

    let priceChange24h: number | null = null;
    if (stats && stats.priceOpen && stats.priceClose && stats.priceOpen > 0) {
      priceChange24h = sanitizeChange((stats.priceClose - stats.priceOpen) / stats.priceOpen);
    }

    // Value 24h volume at the current native/USD rate so it works retroactively
    // even for swaps ingested before the USD reference was known.
    const volNative = stats?.volumeNative ?? 0;
    const volUsd = ethUsd !== null ? volNative * ethUsd : (stats?.volumeUsd ?? 0);

    // Price from THIS pool only — full graph walks make /tokens/:addr and
    // /pairs time out under load (token pages show "No pairs found").
    const priceNative = await this.price.spotPriceNativeFromPair(pair, base);
    const priceUsd =
      priceNative !== null && ethUsd !== null ? priceNative * ethUsd : null;

    return {
      address: pair.address,
      factory: pair.factory,
      createdBlock: pair.createdBlock,
      version: pairDtoVersion(pair),
      feeTier: pair.feeTier ?? null,
      base: baseDto,
      quote: quoteDto,
      reserveBase,
      reserveQuote,
      priceNative,
      priceUsd,
      marketCapUsd: baseTok
        ? this.marketCapUsdFromToken(baseTok, priceUsd, liq.usd)
        : null,
      liquidityUsd: liq.usd,
      liquidityNative: liq.native,
      volume24hUsd: volUsd,
      volume24hNative: volNative,
      txns24h: stats?.txCount ?? 0,
      priceChange24h,
      lastTs: pair.lastTs,
    };
  }

  public async stats(): Promise<{
    tokens: number;
    pairs: number;
    swaps: number;
    lastProcessedBlock: number | null;
    nativeUsd: number | null;
  }> {
    return {
      tokens: await this.repos.tokens.count(),
      pairs: await this.repos.pairs.count(),
      swaps: await this.repos.swaps.count(),
      lastProcessedBlock: (await this.repos.meta.getNumber("lastProcessedBlock")) ?? null,
      nativeUsd: await this.price.getNativeUsd(),
    };
  }

  /**
   * Pairs list, sortable by 24h volume or liquidity.
   *
   * Building this materializes ~500 price-enriched DTOs — a synchronous,
   * event-loop-blocking scan (`better-sqlite3`). To keep the API responsive
   * under concurrent load, results are cached with **stale-while-revalidate**:
   * a fresh entry is returned directly; a stale entry is returned *immediately*
   * while a single background refresh (deduped via `pairsListRefreshing`)
   * recomputes it. That way at most one rebuild runs per key instead of every
   * concurrent request piling up behind its own rebuild (which was the main
   * source of multi-second tail latency measured under load).
   *
   * `versions` keeps only pairs of those AMM families, and it is applied before
   * the limit, so `limit` matching rows come back. The DeFi LP surface asks for
   * v2 and v3, because v4 pools have no contract to add liquidity to. A
   * filtered list is cached under its own key. Without a filter, or with all
   * three versions named, the key and the response are the unfiltered ones.
   *
   * `confirmed` keeps only pools whose stored reserves the DB can stand behind
   * (see pairReserveGate.ts): no self-announced pool, and no pool last seen
   * before a block range the indexer still owes, a routine skip-ahead aside.
   * The DeFi LP list asks for it, because it ranks pools and quotes deposits
   * from those reserves. It is also applied before the limit, and a confirmed
   * list has its own cache key.
   */
  public async pairs(
    limit = 100,
    sort: "volume" | "liquidity" | "recent" = "volume",
    versions?: readonly PairVersion[],
    confirmed = false,
  ): Promise<PairDTO[]> {
    const only = canonicalPairVersions(versions);
    // A filter that names no known version keeps nothing; it never widens.
    if (only?.length === 0) return [];
    const filterKey = (only ? `|${only.join(",")}` : "") + (confirmed ? "|confirmed" : "");
    const cacheKey = `${sort}|${limit}${filterKey}`;
    const nowMs = Date.now();
    const cached = this.pairsListCache.get(cacheKey);

    if (cached) {
      if (nowMs - cached.at < this.pairsListTtlMs) return cached.value;
      // Stale: serve now, refresh once in the background. `setImmediate` lets the
      // current response flush before the (blocking) rebuild runs, so requests
      // arriving during the rebuild window are served the stale value instantly.
      if (!this.pairsListRefreshing.has(cacheKey)) {
        this.pairsListRefreshing.add(cacheKey);
        setImmediate(() => {
          void this.computePairs(limit, sort, only, confirmed)
            .then((value) => {
              this.pairsListCache.set(cacheKey, { at: Date.now(), value });
            })
            .catch(() => {
              // Keep the stale value on failure; a later request retries.
            })
            .finally(() => {
              this.pairsListRefreshing.delete(cacheKey);
            });
        });
      }
      return cached.value;
    }

    // Cold start: single-flight so concurrent callers (e.g. gainers∥losers) share
    // one computePairs instead of rebuilding the 500-DTO list twice.
    const inflight = this.pairsListInflight.get(cacheKey);
    if (inflight) return inflight;

    const pending = this.computePairs(limit, sort, only, confirmed)
      .then((result) => {
        this.pairsListCache.set(cacheKey, { at: Date.now(), value: result });
        return result;
      })
      .finally(() => {
        this.pairsListInflight.delete(cacheKey);
      });
    this.pairsListInflight.set(cacheKey, pending);
    return pending;
  }

  /** Pure (uncached) build of the pairs list. See `pairs()` for the cache layer. */
  private async computePairs(
    limit: number,
    sort: "volume" | "liquidity" | "recent",
    versions?: readonly PairVersion[],
    confirmed = false,
  ): Promise<PairDTO[]> {
    const stats = await this.dayStats();
    const { pairs: listable, owed } = await this.sharedListable();
    // The version filter and the reserve gate run before the pre-sort and the
    // DTO slice below, so the limit × 4 budget goes only to pairs the caller
    // can use. Filtering the finished list instead would leave the DeFi
    // surface empty: on production the 200 deepest pools are all v4. Either
    // branch makes a fresh array to sort, because other builds may hold the
    // shared one.
    const wanted = versions ? new Set<PairVersion>(versions) : undefined;
    // The owed ranges as they stood before the pool read (see readListable).
    // A routine skip-ahead near the head does not count, or every pool not
    // traded since would drop out.
    let owedThrough: number | null = null;
    if (confirmed) {
      if (owed instanceof Error) throw owed;
      owedThrough = owedThroughBlock(owed, this.now());
    }
    const candidates =
      wanted || confirmed
        ? listable.filter(
            (p) => (!wanted || wanted.has(pairDtoVersion(p))) && (!confirmed || reservesConfirmed(p, owedThrough)),
          )
        : listable.slice();
    const ethUsd = await this.price.getNativeUsd();

    // Cheap pre-sort so we only build expensive price DTOs for the top slice.
    if (sort === "volume") {
      candidates.sort(
        (a, b) => (stats.get(b.address)?.volumeNative ?? 0) - (stats.get(a.address)?.volumeNative ?? 0),
      );
    } else if (sort === "recent") {
      candidates.sort((a, b) => b.createdBlock - a.createdBlock);
    } else {
      // liquidity — rough WETH-reserve ranking (2× WETH) without per-pair awaits
      const weth = await this.repos.tokens.get(this.wnative);
      const decimals = weth?.decimals ?? 18;
      const nativeCache = new Map<string, number>();
      for (const c of candidates) {
        if (c.token0 === this.wnative) {
          nativeCache.set(c.address, rawToNumber(c.reserve0, decimals) * 2);
        } else if (c.token1 === this.wnative) {
          nativeCache.set(c.address, rawToNumber(c.reserve1, decimals) * 2);
        } else {
          nativeCache.set(c.address, 0);
        }
      }
      candidates.sort(
        (a, b) => (nativeCache.get(b.address) ?? 0) - (nativeCache.get(a.address) ?? 0),
      );
    }

    const slice = candidates.slice(0, Math.max(limit * 4, 200));
    const addrs = new Set<string>();
    for (const p of slice) {
      addrs.add(this.baseToken(p));
      addrs.add(this.quoteToken(p));
    }
    const tokens = await this.repos.tokens.getMany([...addrs]);

    // Bounded concurrency — no serial tokenDTO / getNativeUsd per pair.
    const concurrency = 12;
    const dtos: PairDTO[] = [];
    for (let i = 0; i < slice.length; i += concurrency) {
      const batch = slice.slice(i, i + concurrency);
      const built = await Promise.all(
        batch.map((p) =>
          this.buildPairDTO(p, stats.get(p.address), { ethUsd, tokens }),
        ),
      );
      for (const dto of built) {
        if ((dto.liquidityUsd ?? 0) >= this.minListingLiquidityUsd) dtos.push(dto);
      }
    }
    return this.sortPairs(dtos, sort).slice(0, limit);
  }

  /**
   * Screener rows rolled up by token — reads pre-aggregated token_listings when
   * available. Prices come from each row's primary pool only (no per-token graph
   * walk) so this stays fast under indexer write load.
   */
  public async listedTokens(
    limit = 100,
    sort: "volume" | "liquidity" | "mcap" | "recent" = "volume",
  ): Promise<ListedTokenDTO[]> {
    const listingSort = sort === "mcap" ? "volume" : sort;
    // mcap needs a slightly wider candidate set; volume/liquidity/recent are
    // already ordered in SQL so fetch exactly what we need (+ small headroom
    // for min-liquidity / missing-token filters).
    const fetchLimit =
      sort === "mcap" ? Math.min(Math.max(limit * 3, 150), 400) : Math.min(Math.max(limit + 40, limit), 250);
    const rows = await this.repos.tokenListings.list(fetchLimit, listingSort);
    if (rows.length > 0) {
      return await this.listedTokensFromRollups(rows, limit, sort);
    }
    // Never fall back to the sync pair-graph walk — it freezes Express for
    // minutes. Return empty until TokenListingRefresher finishes seeding.
    return [];
  }

  private async listedTokensFromRollups(
    rows: TokenListingRow[],
    limit: number,
    sort: "volume" | "liquidity" | "mcap" | "recent",
  ): Promise<ListedTokenDTO[]> {
    const eligible = rows.filter((r) => (r.liquidityUsd ?? 0) >= this.minListingLiquidityUsd);
    if (eligible.length === 0) return [];

    const tokensByAddr = await this.repos.tokens.getMany(eligible.map((r) => r.address));
    const pairsByAddr = await this.pairsByAddress(eligible.map((r) => r.primaryPool));

    const quote = await this.tokenDTO(this.wnative);
    const ethUsd = await this.price.getNativeUsd();
    const rolled: ListedTokenDTO[] = [];

    for (const row of eligible) {
      const token = tokensByAddr.get(row.address.toLowerCase());
      if (!token) continue;
      const pair = pairsByAddr.get(row.primaryPool.toLowerCase());
      const priceNative = pair
        ? await this.price.spotPriceNativeFromPair(pair, token.address)
        : null;
      const priceUsd =
        priceNative !== null && ethUsd !== null ? priceNative * ethUsd : null;

      rolled.push({
        address: token.address,
        symbol: token.symbol,
        name: token.name,
        decimals: token.decimals,
        logoUrl: token.logoUrl?.trim() || null,
        quote,
        primaryPool: row.primaryPool,
        priceNative,
        priceUsd,
        marketCapUsd: this.marketCapUsdFromToken(token, priceUsd, row.liquidityUsd),
        liquidityUsd: row.liquidityUsd,
        volume24hUsd: row.volume24hUsd,
        volume24hNative: row.volume24hNative,
        priceChange24h: sanitizeChange(row.priceChange24h),
        txns24h: row.txns24h,
        pairs: row.pairCount,
        lastTs: row.lastTs,
      });
    }

    return this.sortListedTokens(rolled, sort).slice(0, limit);
  }

  /** FDV from an already-loaded token row — no extra DB / pair scans. */
  private marketCapUsdFromToken(
    token: Token,
    priceUsd: number | null,
    liquidityUsd: number | null,
  ): number | null {
    if (priceUsd === null || priceUsd <= 0) return null;
    if (this.minMcapLiquidityUsd > 0 && (liquidityUsd ?? 0) < this.minMcapLiquidityUsd) {
      return null;
    }
    if (!token.totalSupply || token.totalSupply === "0") return null;
    const supply = rawToNumber(token.totalSupply, token.decimals);
    if (!Number.isFinite(supply) || supply <= 0) return null;
    return this.plausibleMarketCap(priceUsd * supply);
  }

  /** Legacy path when token_listings has not been populated yet (retained for fallback/tests). */
  public async listedTokensLegacy(
    limit = 100,
    sort: "volume" | "liquidity" | "mcap" | "recent" = "volume",
  ): Promise<ListedTokenDTO[]> {
    const stats = await this.dayStats();
    const byBase = new Map<string, PairDTO[]>();

    for (const pair of await this.repos.pairs.list(5000)) {
      if (!(await this.isListable(pair))) continue;
      const dto = await this.buildPairDTO(pair, stats.get(pair.address));
      if ((dto.liquidityUsd ?? 0) < this.minListingLiquidityUsd) continue;
      const base = dto.base.address;
      const list = byBase.get(base) ?? [];
      list.push(dto);
      byBase.set(base, list);
    }

    const quote = await this.tokenDTO(this.wnative);
    const rolled: ListedTokenDTO[] = [];

    for (const [baseAddr, poolDtos] of byBase) {
      const token = await this.repos.tokens.get(baseAddr);
      if (!token) continue;

      let volume24hUsd = 0;
      let volume24hNative = 0;
      let liquidityUsd = 0;
      let txns24h = 0;
      let lastTs = 0;
      let primaryPool = poolDtos[0].address;
      let deepestLiq = -1;
      let priceChange24h: number | null = null;

      for (const d of poolDtos) {
        volume24hUsd += d.volume24hUsd;
        volume24hNative += d.volume24hNative;
        liquidityUsd += d.liquidityUsd ?? 0;
        txns24h += d.txns24h;
        if (d.lastTs > lastTs) lastTs = d.lastTs;
        const liqRank = d.liquidityUsd ?? 0;
        if (liqRank > deepestLiq) {
          deepestLiq = liqRank;
          primaryPool = d.address;
          priceChange24h = d.priceChange24h;
        }
      }

      const priceUsd = await this.price.tokenPriceUsd(baseAddr);
      rolled.push({
        address: token.address,
        symbol: token.symbol,
        name: token.name,
        decimals: token.decimals,
        logoUrl: token.logoUrl?.trim() || null,
        quote,
        primaryPool,
        priceNative: await this.price.tokenPriceNative(baseAddr),
        priceUsd,
        marketCapUsd: await this.marketCapUsd(baseAddr, priceUsd),
        liquidityUsd: liquidityUsd > 0 ? liquidityUsd : null,
        volume24hUsd,
        volume24hNative,
        priceChange24h,
        txns24h,
        pairs: poolDtos.length,
        lastTs,
      });
    }

    return this.sortListedTokens(rolled, sort).slice(0, limit);
  }

  private sortListedTokens(
    dtos: ListedTokenDTO[],
    sort: "volume" | "liquidity" | "mcap" | "recent",
  ): ListedTokenDTO[] {
    switch (sort) {
      case "liquidity":
        return dtos.sort((a, b) => (b.liquidityUsd ?? 0) - (a.liquidityUsd ?? 0));
      case "mcap":
        return dtos.sort((a, b) => (b.marketCapUsd ?? 0) - (a.marketCapUsd ?? 0));
      case "recent":
        return dtos.sort((a, b) => b.lastTs - a.lastTs);
      case "volume":
      default:
        return dtos.sort((a, b) => b.volume24hNative - a.volume24hNative);
    }
  }

  public async pair(address: string): Promise<PairDTO | undefined> {
    const pair = await this.repos.pairs.get(address);
    if (!pair) return undefined;
    const stats = await this.repos.pairHourly.rolling24hForPairs(this.now() - DAY, [
      pair.address,
    ]);
    return await this.buildPairDTO(pair, stats.get(pair.address));
  }

  private sortPairs(dtos: PairDTO[], sort: "volume" | "liquidity" | "recent"): PairDTO[] {
    switch (sort) {
      case "liquidity":
        return dtos.sort((a, b) => (b.liquidityUsd ?? 0) - (a.liquidityUsd ?? 0));
      case "recent":
        return dtos.sort((a, b) => b.createdBlock - a.createdBlock);
      case "volume":
      default:
        // USD is proportional to native by a constant, so native ordering matches
        // USD ordering and is always available.
        return dtos.sort((a, b) => b.volume24hNative - a.volume24hNative);
    }
  }

  /** Trending = highest 24h volume. */
  public async trending(limit = 50): Promise<PairDTO[]> {
    return await this.pairs(limit, "volume");
  }

  public async gainers(limit = 50): Promise<PairDTO[]> {
    const { gainers } = await this.movers(limit);
    return gainers;
  }

  public async losers(limit = 50): Promise<PairDTO[]> {
    const { losers } = await this.movers(limit);
    return losers;
  }

  /**
   * Top 24h gainers + losers from a single pairs(500) scan.
   * Prefer this over calling gainers/losers in parallel (which used to
   * double-compute on cold cache before pairs() single-flight).
   */
  public async movers(limit = 50): Promise<{ gainers: PairDTO[]; losers: PairDTO[] }> {
    const all = await this.pairs(500, "volume");
    const withChange = all.filter((p) => p.priceChange24h !== null);
    const gainers = [...withChange]
      .sort((a, b) => (b.priceChange24h ?? 0) - (a.priceChange24h ?? 0))
      .slice(0, limit);
    const losers = [...withChange]
      .sort((a, b) => (a.priceChange24h ?? 0) - (b.priceChange24h ?? 0))
      .slice(0, limit);
    return { gainers, losers };
  }

  public async tokens(limit = 100): Promise<TokenStatsDTO[]> {
    // Serve from the token_listings rollup (same source as /listed-tokens). The
    // old path awaited buildTokenStats serially for up to 2000 tokens — a
    // pairs.listByToken + pairLiquidity walk per token, i.e. thousands of
    // sequential queries every time the web adapter's 10s cache expired.
    // Headroom covers rows skipped because their token metadata is missing.
    const rows = await this.repos.tokenListings.list(limit + 40, "volume");
    if (rows.length === 0) {
      // Cold start before TokenListingRefresher seeds the rollup: serve bare
      // metadata rather than reviving the serial per-token stats walk.
      const tokens = await this.repos.tokens.list(limit);
      return tokens.map((t) => this.tokenStatsPlaceholder(t));
    }
    const dtos = await this.tokenStatsFromListings(rows);
    return dtos.sort((a, b) => b.volume24hNative - a.volume24hNative).slice(0, limit);
  }

  /**
   * TokenStatsDTO rows from pre-aggregated token_listings — volume/liquidity/
   * change come straight from the rollup; only the spot price is resolved live,
   * from each row's primary pool (batched pair + token reads, no per-token walk).
   */
  private async tokenStatsFromListings(rows: TokenListingRow[]): Promise<TokenStatsDTO[]> {
    if (rows.length === 0) return [];
    const [tokensByAddr, pairsByAddr, ethUsd] = await Promise.all([
      this.repos.tokens.getMany(rows.map((r) => r.address)),
      this.pairsByAddress(rows.map((r) => r.primaryPool)),
      this.price.getNativeUsd(),
    ]);

    const out: TokenStatsDTO[] = [];
    for (const row of rows) {
      const token = tokensByAddr.get(row.address.toLowerCase());
      if (!token) continue;
      const pair = pairsByAddr.get(row.primaryPool.toLowerCase());
      const priceNative = pair
        ? await this.price.spotPriceNativeFromPair(pair, token.address)
        : null;
      const priceUsd =
        priceNative !== null && ethUsd !== null ? priceNative * ethUsd : null;
      out.push({
        address: token.address,
        symbol: token.symbol,
        name: token.name,
        decimals: token.decimals,
        logoUrl: token.logoUrl?.trim() || null,
        priceNative,
        priceUsd,
        marketCapUsd: this.marketCapUsdFromToken(token, priceUsd, row.liquidityUsd),
        liquidityUsd: row.liquidityUsd,
        volume24hUsd: row.volume24hUsd,
        volume24hNative: row.volume24hNative,
        priceChange24h: sanitizeChange(row.priceChange24h),
        pairs: row.pairCount,
      });
    }
    return out;
  }

  /** Metadata-only stats row for a token absent from the rollup (no pool walk). */
  private tokenStatsPlaceholder(token: Token): TokenStatsDTO {
    return {
      address: token.address,
      symbol: token.symbol,
      name: token.name,
      decimals: token.decimals,
      logoUrl: token.logoUrl?.trim() || null,
      priceNative: null,
      priceUsd: null,
      marketCapUsd: null,
      liquidityUsd: null,
      volume24hUsd: 0,
      volume24hNative: 0,
      priceChange24h: null,
      pairs: 0,
    };
  }

  public async token(
    address: string,
    opts?: { includePairList?: boolean },
  ): Promise<(TokenStatsDTO & { pairs: number; pairList: PairDTO[] }) | undefined> {
    const token = await this.repos.tokens.get(address);
    if (!token) return undefined;
    const pairs = await this.repos.pairs.listByToken(token.address);
    // Prefer WETH markets (fast reserve pricing). Non-WETH pools force graph walks
    // that make /tokens/:addr time out.
    const isWeth = (p: Pair) => p.token0 === this.wnative || p.token1 === this.wnative;
    const wethPairs = pairs.filter(isWeth).sort((a, b) => b.lastTs - a.lastTs);
    const ranked = (wethPairs.length > 0 ? wethPairs : [...pairs].sort((a, b) => b.lastTs - a.lastTs));
    const forDto = ranked.slice(0, 12);
    // Scoped hourly rollup — never scan the full pair_hourly table for one token.
    const stats = await this.repos.pairHourly.rolling24hForPairs(
      this.now() - DAY,
      forDto.map((p) => p.address),
    );
    const base = await this.buildTokenStats(token, stats, ranked);
    if (opts?.includePairList === false) {
      return { ...base, pairs: pairs.length, pairList: [] };
    }
    const pairList: PairDTO[] = [];
    for (const p of forDto) pairList.push(await this.buildPairDTO(p, stats.get(p.address)));
    pairList.sort((a, b) => (b.liquidityUsd ?? 0) - (a.liquidityUsd ?? 0));
    return { ...base, pairs: pairs.length, pairList };
  }

  private async buildTokenStats(
    token: Token,
    stats: Map<string, PairWindowStats>,
    pairsOverride?: Pair[],
  ): Promise<TokenStatsDTO> {
    const pairs = pairsOverride ?? (await this.repos.pairs.listByToken(token.address));
    const ethUsd = await this.price.getNativeUsd();
    let liquidityUsd = 0;
    let volume24hNative = 0;
    let hasLiq = false;
    // Track the deepest pair so the token's headline 24h change reflects its
    // most liquid market rather than an average across thin pairs.
    let deepestLiq = -1;
    let priceChange24h: number | null = null;
    let deepestPair: Pair | null = null;
    for (const p of pairs) {
      const liq = await this.price.pairLiquidity(p);
      if (liq.usd !== null) {
        liquidityUsd += liq.usd;
        hasLiq = true;
      }
      const s = stats.get(p.address);
      volume24hNative += s?.volumeNative ?? 0;
      const liqRank = liq.native ?? liq.usd ?? 0;
      if (liqRank > deepestLiq) {
        deepestLiq = liqRank;
        deepestPair = p;
        if (s && s.priceOpen && s.priceClose && s.priceOpen > 0) {
          priceChange24h = sanitizeChange((s.priceClose - s.priceOpen) / s.priceOpen);
        }
      }
    }
    const priceNative = deepestPair
      ? await this.price.spotPriceNativeFromPair(deepestPair, token.address)
      : null;
    const priceUsd =
      priceNative !== null && ethUsd !== null ? priceNative * ethUsd : null;
    return {
      address: token.address,
      symbol: token.symbol,
      name: token.name,
      decimals: token.decimals,
      logoUrl: token.logoUrl?.trim() || null,
      priceNative,
      priceUsd,
      marketCapUsd: this.marketCapUsdFromToken(token, priceUsd, hasLiq ? liquidityUsd : null),
      liquidityUsd: hasLiq ? liquidityUsd : null,
      volume24hUsd: ethUsd !== null ? volume24hNative * ethUsd : 0,
      volume24hNative,
      priceChange24h,
      pairs: pairs.length,
    };
  }

  public async recentSwapsByPair(pair: string, limit = 50): Promise<Swap[]> {
    return await this.repos.swaps.recentByPair(pair, limit);
  }

  public async recentSwapsByToken(token: string, limit = 50): Promise<Swap[]> {
    const pairs = (await this.repos.pairs.listByToken(token)).map((p) => p.address);
    const all: Swap[] = [];
    for (const p of pairs) all.push(...(await this.repos.swaps.recentByPair(p, limit)));
    return all.sort((a, b) => b.ts - a.ts || b.logIndex - a.logIndex).slice(0, limit);
  }

  /** Resolve a raw swap into a base/quote-oriented, human-readable trade. */
  private buildTrade(swap: Swap, pair: Pair, tokens: Map<string, Token>): TradeDTO {
    const t0 = this.toTokenDTO(pair.token0, tokens.get(pair.token0));
    const t1 = this.toTokenDTO(pair.token1, tokens.get(pair.token1));
    const baseIsToken0 = this.baseToken(pair) === pair.token0;
    const baseDto = baseIsToken0 ? t0 : t1;
    const quoteDto = baseIsToken0 ? t1 : t0;

    const net0 = rawToNumber(sub(swap.amount0In, swap.amount0Out), t0.decimals);
    const net1 = rawToNumber(sub(swap.amount1In, swap.amount1Out), t1.decimals);
    const poolBase = baseIsToken0 ? net0 : net1;
    const poolQuote = baseIsToken0 ? net1 : net0;
    // Pool-centric: negative base = base left pool (trader bought). Negate for display
    // so +base = received by trader (buy) and -base = sold, matching DexScreener UX.
    const side = poolBase < 0 ? "buy" : "sell";
    const baseAmount = -poolBase;
    const quoteAmount = -poolQuote;

    return {
      block: swap.block,
      ts: swap.ts,
      txHash: swap.txHash,
      logIndex: swap.logIndex,
      sender: swap.sender,
      recipient: swap.recipient,
      side,
      pair: swap.pair,
      base: baseDto,
      quote: quoteDto,
      baseAmount,
      quoteAmount,
      priceUsd: swap.priceUsd,
      amountUsd: swap.amountUsd,
    };
  }

  private async toTrades(swaps: Swap[]): Promise<TradeDTO[]> {
    if (swaps.length === 0) return [];
    const pairs = await this.pairsByAddress(swaps.map((s) => s.pair));
    const tokens = await this.tokensForPairs(pairs.values());
    const out: TradeDTO[] = [];
    for (const s of swaps) {
      const pair = pairs.get(s.pair.toLowerCase());
      if (!pair) continue;
      out.push(this.buildTrade(s, pair, tokens));
    }
    return out;
  }

  public async pairActivity(pairAddress: string, windowSec = DAY): Promise<PairActivityDTO | null> {
    const pair = await this.repos.pairs.get(pairAddress);
    if (!pair) return null;

    const nowMs = Date.now();
    // Cap activity scans — pair-page polls must not stampede a full-day DISTINCT.
    const cappedWindow = Math.min(Math.max(windowSec, 60), 6 * 3600);
    const cacheKey = `${pair.address}|${cappedWindow}`;
    const cached = this.pairActivityCache.get(cacheKey);
    if (cached && nowMs - cached.at < this.pairStatsTtlMs) return cached.value;

    const since = this.now() - cappedWindow;
    const baseIsToken0 = this.baseToken(pair) === pair.token0;
    // Aggregated in SQLite — no per-row JS materialization even for 100k+ swaps.
    const a = await this.repos.swaps.pairActivityStats(pair.address, since, baseIsToken0);

    const headBlock = await this.repos.meta.getNumber("lastProcessedBlock");
    const poolAgeSec =
      headBlock !== undefined && headBlock > pair.createdBlock
        ? Math.round((headBlock - pair.createdBlock) * 0.1)
        : null;

    const value: PairActivityDTO = {
      windowSec: cappedWindow,
      buys: a.buys,
      sells: a.sells,
      buyVolumeUsd: a.buyVolumeUsd,
      sellVolumeUsd: a.sellVolumeUsd,
      buyers: a.buyers,
      sellers: a.sellers,
      poolAgeSec,
    };

    if (this.pairActivityCache.size >= this.pairStatsCacheMax) {
      for (const [k, v] of this.pairActivityCache) {
        if (nowMs - v.at >= this.pairStatsTtlMs) this.pairActivityCache.delete(k);
      }
    }
    this.pairActivityCache.set(cacheKey, { at: nowMs, value });
    return value;
  }

  /**
   * DexScreener-shaped multi-window stats for a pair, computed on demand from the
   * hot swap window (one indexed scan of the pair's last 24h). The windows nest,
   * so a single pass fills 5m/1h/6h/24h. Buy/sell uses the pool-centric base
   * orientation (base leaving the pool = a buy), matching {@link buildTrade}.
   */
  public async pairStats(pairAddress: string): Promise<PairStatsDTO | null> {
    const pair = await this.repos.pairs.get(pairAddress);
    if (!pair) return null;

    const nowMs = Date.now();
    const cached = this.pairStatsCache.get(pair.address);
    if (cached && nowMs - cached.at < this.pairStatsTtlMs) return cached.value;

    const now = this.now();
    const baseAddr = this.baseToken(pair);
    const baseIsToken0 = baseAddr === pair.token0;
    // Cap the raw-swap scan at 1h (m5+h1). h6/h24 come from pair_hourly so
    // pair-page polls don't stampede COUNT DISTINCT over a full day of swaps.
    const m5Cutoff = now - STAT_WINDOWS[0].sec;
    const h1Cutoff = now - STAT_WINDOWS[1].sec;
    const h24Cutoff = now - STAT_WINDOWS[3].sec;

    const [shortWin, hourly, spotUsd, spotNative] = await Promise.all([
      this.repos.swaps.pairWindowStats(
        pair.address,
        [m5Cutoff, h1Cutoff, h1Cutoff, h1Cutoff],
        baseIsToken0,
      ),
      this.repos.pairHourly.rolling24hForPairs(h24Cutoff, [pair.address]),
      this.price.spotPriceUsdFromPair(pair, baseAddr),
      this.price.spotPriceNativeFromPair(pair, baseAddr),
    ]);

    const h24 = hourly.get(pair.address);
    const fromSwap = (w: (typeof shortWin.windows)[number]): WindowStatsDTO => ({
      volumeUsd: w.volumeUsd,
      volumeNative: w.volumeNative,
      txns: w.txns,
      buys: w.buys,
      sells: w.sells,
      buyVolumeUsd: w.buyVolumeUsd,
      sellVolumeUsd: w.sellVolumeUsd,
      makers: w.makers,
      priceChange:
        w.openPrice != null && w.openPrice > 0 && w.closePrice != null
          ? sanitizeChange((w.closePrice - w.openPrice) / w.openPrice)
          : null,
    });

    const fromHourly = (scale: number): WindowStatsDTO => {
      if (!h24) {
        return {
          volumeUsd: 0,
          volumeNative: 0,
          txns: 0,
          buys: 0,
          sells: 0,
          buyVolumeUsd: 0,
          sellVolumeUsd: 0,
          makers: 0,
          priceChange: null,
        };
      }
      return {
        volumeUsd: h24.volumeUsd * scale,
        volumeNative: h24.volumeNative * scale,
        txns: Math.floor(h24.txCount * scale),
        buys: 0,
        sells: 0,
        buyVolumeUsd: 0,
        sellVolumeUsd: 0,
        makers: 0,
        priceChange:
          h24.priceOpen != null && h24.priceOpen > 0 && h24.priceClose != null
            ? sanitizeChange((h24.priceClose - h24.priceOpen) / h24.priceOpen)
            : null,
      };
    };

    const value: PairStatsDTO = {
      pair: pair.address,
      priceUsd: spotUsd,
      priceNative: spotNative,
      windows: {
        m5: fromSwap(shortWin.windows[0]),
        h1: fromSwap(shortWin.windows[1]),
        h6: fromHourly(6 / 24),
        h24: {
          ...fromHourly(1),
          // Prefer real 24h price change from hourly open/close.
          priceChange:
            h24?.priceOpen != null && h24.priceOpen > 0 && h24.priceClose != null
              ? sanitizeChange((h24.priceClose - h24.priceOpen) / h24.priceOpen)
              : null,
        },
      },
      lastTs: shortWin.lastTs || pair.lastTs,
    };

    if (this.pairStatsCache.size >= this.pairStatsCacheMax) {
      for (const [k, v] of this.pairStatsCache) {
        if (nowMs - v.at >= this.pairStatsTtlMs) this.pairStatsCache.delete(k);
      }
    }
    this.pairStatsCache.set(pair.address, { at: nowMs, value });
    return value;
  }

  /** Batch lite token stats (metadata + spot) — replaces N× `/tokens/:id?lite=1`. */
  public async tokensLite(addresses: string[]): Promise<TokenStatsDTO[]> {
    const unique = [
      ...new Set(
        addresses
          .map((a) => a.trim().toLowerCase())
          .filter((a) => /^0x[a-f0-9]{40}$/.test(a)),
      ),
    ].slice(0, 100);
    if (unique.length === 0) return [];
    const [tokens, ethUsd, dayStats] = await Promise.all([
      this.repos.tokens.getMany(unique),
      this.price.getNativeUsd(),
      this.dayStats(),
    ]);

    const buildOne = async (addr: string): Promise<TokenStatsDTO | null> => {
      const t = tokens.get(addr);
      if (!t) return null;
      const pairs = await this.repos.pairs.listByToken(t.address);
      // Prefer WETH market (matches listed-tokens primary pool) — avoid scanning
      // liquidity for every pair on the batch path.
      const pair =
        pairs.find((p) => p.token0 === this.wnative || p.token1 === this.wnative) ??
        pairs[0] ??
        null;
      const priceNative = pair
        ? await this.price.spotPriceNativeFromPair(pair, t.address)
        : null;
      const priceUsd =
        priceNative !== null && ethUsd !== null ? priceNative * ethUsd : null;
      const liq = pair ? await this.price.pairLiquidity(pair) : { usd: null, native: null };
      let priceChange24h: number | null = null;
      if (pair) {
        const s = dayStats.get(pair.address);
        if (s && s.priceOpen && s.priceClose && s.priceOpen > 0) {
          priceChange24h = sanitizeChange((s.priceClose - s.priceOpen) / s.priceOpen);
        }
      }
      return {
        address: t.address,
        symbol: t.symbol,
        name: t.name,
        decimals: t.decimals,
        logoUrl: t.logoUrl?.trim() || null,
        priceNative,
        priceUsd,
        marketCapUsd: this.marketCapUsdFromToken(t, priceUsd, liq.usd),
        liquidityUsd: liq.usd,
        volume24hUsd: 0,
        volume24hNative: 0,
        priceChange24h,
        pairs: pairs.length,
      };
    };

    const out: TokenStatsDTO[] = [];
    const concurrency = 12;
    for (let i = 0; i < unique.length; i += concurrency) {
      const slice = unique.slice(i, i + concurrency);
      const rows = await Promise.all(slice.map((addr) => buildOne(addr)));
      for (const row of rows) if (row) out.push(row);
    }
    return out;
  }

  public async tradesByPair(pair: string, limit = 50): Promise<TradeDTO[]> {
    return await this.toTrades(await this.recentSwapsByPair(pair, limit));
  }

  public async tradesByToken(token: string, limit = 50): Promise<TradeDTO[]> {
    return await this.toTrades(await this.recentSwapsByToken(token, limit));
  }

  /**
   * `minUsd` is a dust floor applied in SQL, so `limit` still returns `limit`
   * rows that clear it — the Live Feed fetches exactly what it renders.
   */
  public async recentTrades(
    limit = 50,
    sinceTs?: number,
    minUsd?: number,
  ): Promise<TradeDTO[]> {
    return await this.toTrades(await this.repos.swaps.recent(limit, sinceTs, minUsd));
  }

  /**
   * Full DEX swap history for a wallet from the permanent archive (survives hot
   * swap pruning). Paginate with `beforeTs` (exclusive upper bound on `ts`).
   */
  public async tradesByWallet(
    wallet: string,
    limit = 200,
    beforeTs?: number,
  ): Promise<TradeDTO[]> {
    const rows = await this.repos.swapArchive.byTrader(wallet, limit, beforeTs);
    if (rows.length === 0 && beforeTs == null) {
      // Cold start before archive is seeded — fall back to the hot swaps window.
      return await this.toTrades(await this.repos.swaps.recentByWallet(wallet, limit));
    }
    const pairs = await this.pairsByAddress(rows.map((r) => r.pair));
    const tokens = await this.tokensForPairs(pairs.values());
    const out: TradeDTO[] = [];
    for (const r of rows) {
      const pair = pairs.get(r.pair.toLowerCase());
      if (!pair) continue;
      const base = this.baseToken(pair);
      const quote = this.quoteToken(pair);
      out.push({
        block: r.block,
        ts: r.ts,
        txHash: r.txHash,
        logIndex: r.logIndex,
        sender: r.trader,
        recipient: r.trader,
        side: r.side === "sell" ? "sell" : "buy",
        pair: r.pair,
        base: this.toTokenDTO(base, tokens.get(base)),
        quote: this.toTokenDTO(quote, tokens.get(quote)),
        baseAmount: 0,
        quoteAmount: 0,
        priceUsd: r.priceUsd,
        amountUsd: r.amountUsd,
      });
    }
    return out;
  }

  /** Top traders for a pair from the persistent rollup. */
  public async topTraders(
    pair: string,
    limit = 50,
    sort: "volume" | "net" = "volume",
  ): Promise<
    Array<{
      trader: string;
      buyVolumeUsd: number;
      sellVolumeUsd: number;
      totalVolumeUsd: number;
      buyCount: number;
      sellCount: number;
      netNative: number;
      firstTs: number;
      lastTs: number;
    }>
  > {
    const rows = await this.repos.traderStats.topByPair(pair.toLowerCase(), limit, sort);
    return rows.map((r) => ({
      trader: r.trader,
      buyVolumeUsd: r.buyVolumeUsd,
      sellVolumeUsd: r.sellVolumeUsd,
      totalVolumeUsd: r.buyVolumeUsd + r.sellVolumeUsd,
      buyCount: r.buyCount,
      sellCount: r.sellCount,
      netNative: r.netNative,
      firstTs: r.firstTs,
      lastTs: r.lastTs,
    }));
  }

  /**
   * The global Top Traders board — verified clamp-PnL (owner ruling
   * 2026-08-23), refreshed by TraderLeaderboardJob. Meta carries the
   * eligibility floors and freshness so the page can print its honesty
   * labels; rows never come from a live scan.
   */
  public async traderLeaderboard(
    limit = 50,
    floors: { minTrades: number; minVolumeUsd: number } = { minTrades: 5, minVolumeUsd: 500 },
    includeAutomated = false,
  ): Promise<{
    rows: Array<{
      trader: string;
      realizedPnl: number;
      volumeUsd: number;
      tradeCount: number;
      /** Of tradeCount, those that carried a price and actually scored. */
      pricedTradeCount: number;
      tokenCount: number;
      winTokens: number;
      lossTokens: number;
      lastTs: number;
      automatedReason: string | null;
      /** TEMPORARY: placeholder demo row, never a real trading result. */
      demo?: boolean;
    }>;
    computedTs: number | null;
    minTrades: number;
    minVolumeUsd: number;
    /** Eligible wallets the automated filter is holding back. */
    automatedHidden: number;
    includeAutomated: boolean;
    automatedCriteria: typeof AUTOMATED_CRITERIA;
  }> {
    const [rowsRaw, computedTs, automatedHidden] = await Promise.all([
      this.repos.traderPnl.leaderboard(limit, includeAutomated),
      this.repos.traderPnl.leaderboardComputedTs(),
      this.repos.traderPnl.countAutomated(),
    ]);
    // TEMPORARY demo pin — see demoPinAddress(). Off unless the env names an
    // address. The row is flagged so the UI can stamp it; nothing unmarked.
    const demoPin = demoPinAddress();
    const rows = demoPin
      ? [
          {
            trader: demoPin,
            ...DEMO_PIN_ROW,
            lastTs: Math.floor(Date.now() / 1000),
            computedTs: computedTs ?? Math.floor(Date.now() / 1000),
            automatedReason: null,
            demo: true,
          },
          ...rowsRaw.filter((r) => r.trader.toLowerCase() !== demoPin),
        ].slice(0, limit)
      : rowsRaw;
    return {
      rows: rows.map((r) => ({
        trader: r.trader,
        realizedPnl: r.realizedPnl,
        volumeUsd: r.volumeUsd,
        tradeCount: r.tradeCount,
        pricedTradeCount: r.pricedTradeCount,
        tokenCount: r.tokenCount,
        winTokens: r.winTokens,
        lossTokens: r.lossTokens,
        lastTs: r.lastTs,
        automatedReason: r.automatedReason,
        // MUST survive this mapping: without it the pinned row reaches the UI
        // indistinguishable from a real trading result, which is the single
        // outcome the demo pin's guardrails exist to prevent.
        ...((r as { demo?: boolean }).demo === true ? { demo: true as const } : {}),
      })),
      computedTs,
      minTrades: floors.minTrades,
      minVolumeUsd: floors.minVolumeUsd,
      automatedHidden,
      includeAutomated,
      automatedCriteria: AUTOMATED_CRITERIA,
    };
  }

  /**
   * One trader's verified per-pair PnL breakdown, pairs enriched for
   * display. The receipts drill-down (individual archived trades with tx
   * hashes) is served separately via traderTrades.
   */
  public async traderPnlBreakdown(
    trader: string,
    limit = 25,
  ): Promise<{
    trader: string;
    totals: {
      realizedPnl: number;
      volumeUsd: number;
      tradeCount: number;
      pricedTradeCount: number;
      tokenCount: number;
      /** Tokens closed in profit / loss — the share card's "Tokens up". */
      winTokens: number;
      lossTokens: number;
      /** Lifetime span (unix s) — "trading here since …". */
      firstTs: number;
      lastTs: number;
      /**
       * Mark-to-market over the OPEN positions we can price: null when open
       * positions exist but none are priceable, 0 when nothing is held.
       * Partial coverage is disclosed by the two counts below, never hidden.
       */
      unrealizedPnl: number | null;
      /** Open positions with both a live price and a seen cost basis. */
      pricedPositions: number;
      /** Open positions excluded from unrealizedPnl (no price or no basis). */
      unpricedPositions: number;
    };
    tokens: Array<{
      token: string;
      symbol: string;
      logoUrl: string | null;
      realizedPnl: number;
      boughtUsd: number;
      soldUsd: number;
      tradeCount: number;
      pricedTradeCount: number;
      /** An out-of-order swap was refused here; the row understates. */
      stale: boolean;
      lastTs: number;
      /** Tokens still held (clamped ≥0 by the PnL engine). */
      positionQty: number;
      /** Average cost over SEEN buys; null when no buy was ever priced. */
      avgCostUsd: number | null;
      /** Live price for held rows; null when unpriceable or nothing held. */
      currentPriceUsd: number | null;
      /**
       * positionQty × (price − avgCost). null = held but unknowable (missing
       * price or basis) — NEVER 0, which is reserved for closed positions.
       */
      unrealizedPnl: number | null;
      /** The token's deepest pool (token_listings) — sparkline/chart anchor. */
      primaryPool: string | null;
    }>;
  }> {
    // Totals come from an aggregate over ALL of this trader's tokens, not from
    // summing the page below. The page is the biggest `limit` positions; a
    // heavy trader holds hundreds more, and totalling only what fitted made
    // the drill-down contradict the board row it is supposed to corroborate.
    const [rows, totals, open] = await Promise.all([
      this.repos.traderPnl.byTrader(trader.toLowerCase(), limit),
      this.repos.traderPnl.totalsByTrader(trader.toLowerCase()),
      // Unrealized totals price the open book, not the page: the page is the
      // biggest |realized| rows, which skews to CLOSED positions. Capped and
      // basis-ordered so a dust-holding whale prices the rows that matter.
      this.repos.traderPnl.openPositionsByTrader(trader.toLowerCase(), 200),
    ]);
    // Mark prices come from the token's PRIMARY POOL spot — the same number
    // the token page shows — never the recursive route walk: a poisoned
    // intermediary once ranked as "deepest" and marked an $80 dust bag at
    // $5.7B (found on deploy, 2026-08-27). Unlisted tokens (below the
    // screener's own listing/liquidity floor) stay unpriced — disclosed via
    // unpricedPositions, not invented. One batched listing read covers the
    // page and the open book (they overlap).
    // Every page row rides along too: primaryPool feeds the UI's sparklines.
    const listingTokens = new Set<string>();
    for (const r of rows) listingTokens.add(r.token);
    for (const r of open) listingTokens.add(r.token);
    const listings = await this.repos.tokenListings.getMany([...listingTokens]);
    const priceByToken = new Map<string, number | null>();
    const priceOf = async (token: string): Promise<number | null> => {
      const cached = priceByToken.get(token);
      if (cached !== undefined) return cached;
      let p: number | null = null;
      const listing = listings.get(token);
      if (listing) {
        const pair = await this.repos.pairs.get(listing.primaryPool);
        if (pair) p = await this.price.spotPriceUsdFromPair(pair, token);
      }
      priceByToken.set(token, p);
      return p;
    };
    const markToMarket = async (
      r: TraderPnlRow,
    ): Promise<{
      avgCostUsd: number | null;
      currentPriceUsd: number | null;
      unrealizedPnl: number | null;
    }> => {
      const avgCostUsd = r.boughtQty > 0 && r.boughtUsd > 0 ? r.boughtUsd / r.boughtQty : null;
      if (r.positionQty <= 0) {
        // Closed: unrealized is genuinely zero, not unknown.
        return { avgCostUsd, currentPriceUsd: null, unrealizedPnl: 0 };
      }
      const currentPriceUsd = await priceOf(r.token);
      const unrealizedPnl =
        currentPriceUsd !== null && avgCostUsd !== null
          ? r.positionQty * (currentPriceUsd - avgCostUsd)
          : null;
      return { avgCostUsd, currentPriceUsd, unrealizedPnl };
    };
    let unrealizedSum = 0;
    let pricedPositions = 0;
    for (const r of open) {
      const m = await markToMarket(r);
      if (m.unrealizedPnl !== null) {
        unrealizedSum += m.unrealizedPnl;
        pricedPositions += 1;
      }
    }
    const unrealizedPnl = open.length > 0 && pricedPositions === 0 ? null : unrealizedSum;
    // Rows ARE per token now, so the panel headed "By token" is literally one
    // row per token — no pool lookup, no grouping, nothing to reconcile.
    const tokens = [];
    for (const r of rows) {
      const [dto, m] = await Promise.all([this.tokenDTO(r.token), markToMarket(r)]);
      tokens.push({
        token: r.token,
        symbol: dto.symbol || "?",
        logoUrl: dto.logoUrl ?? null,
        realizedPnl: r.realizedPnl,
        boughtUsd: r.boughtUsd,
        soldUsd: r.soldUsd,
        tradeCount: r.tradeCount,
        pricedTradeCount: r.pricedTradeCount,
        stale: r.stale,
        lastTs: r.lastTs,
        positionQty: r.positionQty,
        avgCostUsd: m.avgCostUsd,
        currentPriceUsd: m.currentPriceUsd,
        unrealizedPnl: m.unrealizedPnl,
        primaryPool: listings.get(r.token)?.primaryPool ?? null,
      });
    }
    return {
      trader: trader.toLowerCase(),
      totals: {
        ...totals,
        unrealizedPnl,
        pricedPositions,
        unpricedPositions: open.length - pricedPositions,
      },
      tokens,
    };
  }

  /**
   * The trade replay feed (mandate #3.5): everything a client needs to play
   * one trader's position in one token forward — candles for the busiest
   * pool over the position's window, and the trader's trades in chain order.
   *
   * Interval is chosen so the window fits ~≤400 candles, then COARSENED when
   * the fine candles come back thin: fine intervals live under windowed
   * retention, so an old position simply has no 1m data left — an honest
   * degrade to 1h/4h/1d, never an empty chart presented as "no trading".
   */
  public async traderReplay(
    trader: string,
    token: string,
  ): Promise<{
    token: string;
    symbol: string;
    pool: string | null;
    intervalSec: number;
    candles: Array<{ t: number; o: number; h: number; l: number; c: number }>;
    trades: Array<{
      ts: number;
      side: string;
      amountUsd: number | null;
      priceUsd: number | null;
      txHash: string;
    }>;
    realizedPnl: number | null;
    /** The token's FULL verified trade count — the replay may carry fewer. */
    totalTradeCount: number;
    /** True when the 500-trade replay cap cut this position's tail off. */
    truncated: boolean;
    /** True when the verified total itself is understated (stale row). */
    staleTotal: boolean;
  } | null> {
    const t = trader.toLowerCase();
    const tok = token.toLowerCase();
    // The quote asset itself is unreplayable BY CONSTRUCTION: archive rows
    // carry side/price relative to each pool's BASE (the non-native side), so
    // WETH is never a base, holds no trader_pnl row, and a "WETH replay"
    // would animate a fabricated counter over the trader's meme trades. The
    // early return also skips listByToken(wnative), the documented ~93%%
    // parallel seq scan.
    if (tok === this.wnative) return null;
    // Only pools where the replayed token IS the base — the same orientation
    // trader_pnl accumulated under. A pool holding the token as its QUOTE
    // stores sides/prices about the OTHER token; including it inverted
    // receipts and inflated counts (review-confirmed critical).
    const pools = (await this.repos.pairs.listByToken(tok)).filter(
      (p) => this.baseToken(p) === tok,
    );
    if (pools.length === 0) return null;
    const poolAddrs = pools.map((p) => p.address.toLowerCase());
    const trades = await this.repos.swapArchive.byTraderOnPairs(t, poolAddrs, 500);
    const dto = await this.tokenDTO(tok);
    const pnlRows = await this.repos.traderPnl.getMany([{ trader: t, token: tok }]);
    const pnlRow = pnlRows[0];
    const realizedPnl = pnlRow?.realizedPnl ?? null;
    if (trades.length === 0) {
      return {
        token: tok,
        symbol: dto.symbol || "?",
        pool: null,
        intervalSec: 0,
        candles: [],
        trades: [],
        realizedPnl,
        totalTradeCount: pnlRow?.tradeCount ?? 0,
        truncated: false,
        staleTotal: pnlRow?.stale ?? false,
      };
    }

    // Busiest pool carries the chart, counting only PRICED trades — unpriced
    // rows neither score nor mark, so they must not vote a chartless pool in.
    const byPool = new Map<string, number>();
    for (const s of trades) {
      if (s.priceUsd && s.priceUsd > 0) byPool.set(s.pair, (byPool.get(s.pair) ?? 0) + 1);
    }
    if (byPool.size === 0) for (const s of trades) byPool.set(s.pair, (byPool.get(s.pair) ?? 0) + 1);
    const rankedPools = [...byPool.entries()].sort((a, b) => b[1] - a[1]).map((e) => e[0]);
    const pool = rankedPools[0];

    const firstTs = trades[0].ts;
    const lastTs = trades[trades.length - 1].ts;
    const span = Math.max(lastTs - firstTs, 60);
    const intervals = [60, 300, 900, 3600, 14_400, 86_400];
    let intervalSec = intervals.find((i) => span / i <= 400) ?? 86_400;

    let candles: Array<{ t: number; o: number; h: number; l: number; c: number }> = [];
    let chartPool = pool;
    // A pool can win the vote yet hold no USD candles at any interval; try the
    // next-busiest before settling for an empty chart.
    for (const candidate of rankedPools.slice(0, 3)) {
      let picked = intervals.find((i) => span / i <= 400) ?? 86_400;
      for (;;) {
        const pad = picked * 15;
        const rows = await this.repos.candles.list(
          candidate,
          picked,
          firstTs - pad,
          Math.min(lastTs + pad, Math.floor(Date.now() / 1000)),
        );
        candles = rows.map((c) => ({
          t: c.time,
          o: Number(c.open),
          h: Number(c.high),
          l: Number(c.low),
          c: Number(c.close),
        }));
        const next = intervals[intervals.indexOf(picked) + 1];
        if (candles.length >= 10 || next === undefined) break;
        picked = next; // fine candles pruned by retention — degrade honestly
      }
      if (candles.length > 0) {
        chartPool = candidate;
        intervalSec = picked;
        break;
      }
    }

    return {
      token: tok,
      symbol: dto.symbol || "?",
      pool: chartPool,
      intervalSec,
      candles,
      trades: trades.map((s) => ({
        ts: s.ts,
        side: s.side,
        amountUsd: s.amountUsd,
        priceUsd: s.priceUsd,
        txHash: s.txHash,
      })),
      realizedPnl,
      totalTradeCount: Math.max(pnlRow?.tradeCount ?? 0, trades.length),
      truncated: trades.length >= 500 && (pnlRow?.tradeCount ?? 0) > trades.length,
      staleTotal: pnlRow?.stale ?? false,
    };
  }

  /** A trader's archived trades (the receipts: every row has its tx hash). */
  public async traderTrades(
    trader: string,
    limit = 50,
    beforeTs?: number,
  ): Promise<
    Array<{
      txHash: string;
      pair: string;
      side: string;
      amountUsd: number | null;
      priceUsd: number | null;
      ts: number;
      block: number;
    }>
  > {
    const rows = await this.repos.swapArchive.byTrader(trader.toLowerCase(), limit, beforeTs);
    return rows.map((r) => ({
      txHash: r.txHash,
      pair: r.pair,
      side: r.side,
      amountUsd: r.amountUsd,
      priceUsd: r.priceUsd,
      ts: r.ts,
      block: r.block,
    }));
  }

  /** Native (WETH) reserve currently in a pool, in native units, if present. */
  private async nativeInPool(pair: Pair): Promise<number | null> {
    const weth = await this.tokenDTO(this.wnative);
    if (pair.token0 === this.wnative) return rawToNumber(pair.reserve0, weth.decimals);
    if (pair.token1 === this.wnative) return rawToNumber(pair.reserve1, weth.decimals);
    return null;
  }

  /**
   * Attribute a stored launch to its launchpad. A row's `factory` is either the
   * pad's event factory (TokenLaunched path) or its pool factory (synthesized
   * path); anything configured as a legacy LAUNCH_FACTORY_ADDRESS resolves to
   * NOXA, and unmatched factories fall through to the "unknown" pseudo-pad.
   */
  private padForLaunchFactory(factory: string): LaunchpadEntry {
    const f = factory.toLowerCase();
    const pad = byLaunchEventFactory(f) ?? byPoolFactory(f);
    if (pad) return pad;
    if (this.launchCfg.factories.includes(f)) return bySlug("noxa") ?? UNKNOWN_PAD;
    return UNKNOWN_PAD;
  }

  /**
   * Registry override else config default — except NOXA, whose target has
   * always been the LAUNCH_GRADUATION_TARGET_ETH knob; keeping config
   * authoritative there preserves existing operator behavior.
   */
  private graduationTargetFor(pad: LaunchpadEntry): number {
    if (pad.slug === "noxa") return this.launchCfg.graduationTargetNative;
    return pad.graduationTargetNative ?? this.launchCfg.graduationTargetNative;
  }

  /**
   * Public token page for a launch. NOXA keeps its existing config-driven base
   * URL; other pads link out only when the registry knows their site.
   */
  private launchpadUrlFor(pad: LaunchpadEntry, token: string): string {
    if (pad.slug === "noxa") {
      const base = this.launchCfg.launchpadUrl.replace(/\/$/, "");
      return base ? `${base}/${token}` : "";
    }
    if (pad.url) return `${pad.url.replace(/\/$/, "")}/${token}`;
    return "";
  }

  /** Recent launches enriched with pool pricing + graduation progress. */
  public async launches(limit = 60): Promise<LaunchDTO[]> {
    const rows = await this.repos.launches.list(limit);
    const stats = await this.dayStats();

    // Three batched reads cover every card's deployer history: the judged
    // per-deployer aggregates, each card token's OWN outcome row (subtracted
    // exactly — a launch must never vouch for itself, and blind minus-one
    // would undercount deployers whose current token is unscored), and the
    // true prior-launch population so coverage claims never depend on how far
    // the outcome backfill has walked.
    const nowSec = Math.floor(Date.now() / 1000);
    const deployers = [...new Set(rows.map((r) => r.deployer.toLowerCase()).filter(Boolean))];
    const summaries = new Map(
      (await this.repos.launchOutcomes.summaryByDeployers(deployers)).map((s) => [s.deployer, s]),
    );
    const ownOutcomes = await this.repos.launchOutcomes.getMany(
      rows.map((r) => r.token.toLowerCase()),
    );
    const populations = await this.repos.launchOutcomes.historyPopulationByDeployers(
      deployers,
      nowSec,
    );

    const out: LaunchDTO[] = [];
    for (const row of rows) {
      const pad = this.padForLaunchFactory(row.factory);
      const target = this.graduationTargetFor(pad);
      const pair = await this.repos.pairs.get(row.pool);
      const pairDto = pair ? await this.buildPairDTO(pair, stats.get(pair.address)) : undefined;
      const tokenDto = await this.tokenDTO(row.token);
      const priceUsd = await this.price.tokenPriceUsd(row.token);
      const nativeInPool = pair ? await this.nativeInPool(pair) : null;
      const progress =
        nativeInPool !== null && target > 0
          ? Math.max(0, Math.min(100, (nativeInPool / target) * 100))
          : null;

      out.push({
        token: row.token,
        deployer: row.deployer,
        pool: row.pool,
        pairToken: row.pairToken,
        block: row.block,
        ts: row.ts,
        txHash: row.txHash,
        symbol: tokenDto.symbol,
        name: tokenDto.name,
        decimals: tokenDto.decimals,
        logoUrl: tokenDto.logoUrl,
        priceUsd,
        marketCapUsd: await this.marketCapUsd(row.token, priceUsd),
        liquidityUsd: pairDto?.liquidityUsd ?? null,
        volume24hUsd: pairDto?.volume24hUsd ?? 0,
        initialBuyAmount: row.initialBuyAmount ?? "0",
        nativeInPool,
        graduationTarget: target,
        graduationProgress: progress,
        status: progress !== null && progress >= 100 ? "finished" : "ongoing",
        launchpadUrl: this.launchpadUrlFor(pad, row.token),
        source: pad.slug,
        launchpadName: pad.name,
        deployerHistory: this.deployerHistoryFor(
          summaries.get(row.deployer.toLowerCase()),
          ownOutcomes.get(row.token.toLowerCase()),
          populations.get(row.deployer.toLowerCase()),
          row.deployer,
          row.ts,
          nowSec,
        ),
        indexLatencySec: launchDetectionLatencySec({ blockTs: row.ts, firstSeenMs: row.firstSeenMs }),
      });
    }
    return out;
  }

  /**
   * One deployer's full launch record — the dossier page. Unlike the per-card
   * history there is NO own-token subtraction: the subject here is the WALLET,
   * so every judged launch counts, and each launch row carries its own
   * outcome status so the tier math is visible in the open. Null when the
   * deployer has no launches at all.
   */
  public async deployerDossier(deployer: string): Promise<{
    deployer: string;
    tier: "first-launch" | "established" | "mixed" | "high-risk";
    launches: number;
    active: number;
    inactive: number;
    collapsed: number;
    totalJudgeable: number;
    rawTotal: number;
    covered: boolean;
    criteria: typeof DEPLOYER_SCORE_CRITERIA;
    items: Array<{
      token: string;
      symbol: string;
      name: string;
      pool: string;
      ts: number;
      txHash: string;
      source: string;
      launchpadName: string;
      status: "active" | "inactive" | "collapsed" | "young" | null;
      drawdownPct: number | null;
    }>;
  } | null> {
    const key = deployer.toLowerCase();
    const rows = await this.repos.launches.listByDeployer(key, 200);
    if (rows.length === 0) return null;

    const nowSec = Math.floor(Date.now() / 1000);
    const [summaries, populations, outcomes] = await Promise.all([
      this.repos.launchOutcomes.summaryByDeployers([key]),
      this.repos.launchOutcomes.historyPopulationByDeployers([key], nowSec),
      this.repos.launchOutcomes.getMany(rows.map((r) => r.token.toLowerCase())),
    ]);
    const summary = summaries[0];
    const pop = populations.get(key);
    const active = summary?.active ?? 0;
    const inactive = summary?.inactive ?? 0;
    const collapsed = summary?.collapsed ?? 0;
    const launches = active + inactive + collapsed;
    const totalJudgeable = pop?.judgeable ?? 0;

    const items = await Promise.all(
      rows.map(async (r) => {
        const tokenDto = await this.tokenDTO(r.token);
        const outcome = outcomes.get(r.token.toLowerCase());
        const pad = this.padForLaunchFactory(r.factory);
        return {
          token: r.token,
          symbol: tokenDto.symbol,
          name: tokenDto.name,
          pool: r.pool,
          ts: r.ts,
          txHash: r.txHash,
          source: pad.slug,
          launchpadName: pad.name,
          status: outcome?.status ?? null,
          drawdownPct: outcome?.drawdownPct ?? null,
        };
      }),
    );

    return {
      deployer: key,
      tier: deployerTier({ launches, active, collapsed }),
      launches,
      active,
      inactive,
      collapsed,
      totalJudgeable,
      rawTotal: pop?.raw ?? rows.length,
      covered: launches >= totalJudgeable,
      criteria: DEPLOYER_SCORE_CRITERIA,
      items,
    };
  }

  /** Delegates to the shared implementation (services/deployerScore.ts). */
  private deployerHistoryFor(
    summary:
      | { deployer: string; launches: number; active: number; inactive: number; collapsed: number }
      | undefined,
    own: { deployer: string; status: "active" | "inactive" | "collapsed" | "young" } | undefined,
    population: { raw: number; judgeable: number } | undefined,
    deployer: string,
    launchTs: number,
    nowSec: number,
  ): LaunchDTO["deployerHistory"] {
    return computeDeployerHistory({ summary, own, population, deployer, launchTs, nowSec });
  }

  /**
   * Per-pad launch counts from the registry (zero-count pads included, e.g.
   * pools.trade before its V4 ingestion lands). The legacy single-launchpad
   * fields stay at the top level so the current frontend badge keeps working
   * until the frontend half of the launchpads feature ships.
   */
  public async launchpadStatus(): Promise<{
    launchpad: string;
    factory: string;
    graduation_target_eth: string;
    pads: LaunchpadStatusPadDTO[];
    detection: LaunchDetectionStats & { criteria: typeof LAUNCH_RECEIPT_CRITERIA; windowHours: number };
  }> {
    const now = this.now();
    const pads: LaunchpadStatusPadDTO[] = [];
    for (const pad of allLaunchpads()) {
      // A row's factory is the event factory (TokenLaunched path) or the pool
      // factory (synthesized path) — count across both attribution axes.
      const factories = [...pad.launchEventFactories, ...pad.poolFactories];
      pads.push({
        slug: pad.slug,
        name: pad.name,
        kind: pad.kind,
        status: pad.status,
        url: pad.url,
        count24h: await this.repos.launches.countByFactorySince(factories, now - DAY),
        countTotal: await this.repos.launches.countByFactorySince(factories, 0),
      });
    }
    // Detection receipts over a recent window: how fast we saw the launches we
    // saw live. Everything the percentiles exclude is counted and published
    // alongside them, so the sample can always be checked against the total.
    const windowHours = 24;
    // Read one past the cap so a truncated window is DETECTED rather than
    // silently flattering the percentiles: rows come newest-first, so a cut
    // sample drops the oldest launches in the period.
    const cap = 2000;
    const recent = await this.repos.launches.listSince(now - windowHours * 3600, cap + 1);
    const truncated = recent.length > cap;
    const detection = launchDetectionStats(
      recent.slice(0, cap).map((r) => ({ ts: r.ts, firstSeenMs: r.firstSeenMs })),
      { truncated },
    );
    return {
      // Legacy shape — pre-launchpads frontend reads these exact keys.
      launchpad: this.launchCfg.launchpadUrl,
      factory: this.launchCfg.factories.join(","),
      graduation_target_eth: String(this.launchCfg.graduationTargetNative),
      pads,
      detection: { ...detection, criteria: LAUNCH_RECEIPT_CRITERIA, windowHours },
    };
  }

  public async candles(
    pair: string,
    interval: string,
    limit: number,
    opts?: { from?: number; to?: number },
  ): Promise<{ interval: string; candles: Candle[] }> {
    const sec = INTERVALS[interval] ?? INTERVALS["1h"];
    const capped = Math.max(1, Math.min(limit, 1000));
    const to = opts?.to != null && Number.isFinite(opts.to) ? Math.floor(opts.to) : this.now();
    const from =
      opts?.from != null && Number.isFinite(opts.from)
        ? Math.floor(opts.from)
        : to - sec * capped;

    const persisted = (PERSISTED_CANDLE_INTERVALS as readonly number[]).includes(sec);
    if (persisted) {
      const stored = await this.repos.candles.list(pair, sec, from, to);
      if (stored.length > 0) {
        return { interval, candles: sanitizeCandles(stored) };
      }
    }

    return {
      interval,
      candles: sanitizeCandles(await this.repos.swaps.candles(pair, sec, from, to)),
    };
  }

  /**
   * Resolve a best-effort USD close series per token entirely server-side, so the
   * web app never opens the SQLite file directly. For each token we rank its pools
   * (WETH-quoted first), then pick the candle series whose median close is closest
   * to the supplied live spot. Replaces the former direct-DB lib/prices/nest-local-candles.
   */
  public async tokenCandleCloses(
    inputs: Array<{ address: string; spotUsd?: number | null }>,
  ): Promise<Record<string, CandleClosePoint[]>> {
    const out: Record<string, CandleClosePoint[]> = {};
    const seen = new Set<string>();
    const weth = this.wnative;

    for (const input of inputs) {
      const key = String(input?.address ?? "").trim().toLowerCase();
      if (!/^0x[a-f0-9]{40}$/.test(key) || seen.has(key)) continue;
      seen.add(key);
      if (seen.size > 16) break;

      const spot = input.spotUsd ?? null;
      const pairs = (await this.repos.pairs.listByToken(key)).slice(0, 12);
      if (pairs.length === 0) continue;

      // Prefer WETH-quoted pools (their closes are already in native/USD terms).
      const ranked = [...pairs].sort((a, b) => {
        const aW = weth && (a.token0 === weth || a.token1 === weth) ? 1 : 0;
        const bW = weth && (b.token0 === weth || b.token1 === weth) ? 1 : 0;
        return bW - aW;
      });

      let best: CandleClosePoint[] = [];
      let bestScore = -1;
      for (const interval of CANDLE_CLOSE_INTERVALS) {
        for (const p of ranked) {
          // NEWEST 500 buckets, ascending. The previous list(pair, interval,
          // 0, now) + slice(0, 500) kept the OLDEST 500, so once a pair
          // outgrew 500 buckets its sparkline froze at that point forever.
          const rows = await this.repos.candles.listRecent(p.address, interval, 500);
          if (rows.length < 2) continue;
          const series = rows
            .map((r) => {
              const close = saneCloseForSpot(Number(r.close), spot);
              return close != null ? { t: Number(r.time), close } : null;
            })
            .filter((x): x is CandleClosePoint => x != null);
          const isWeth = !!weth && (p.token0 === weth || p.token1 === weth);
          const score = scoreCloseSeries(series, spot, isWeth);
          if (score > bestScore) {
            bestScore = score;
            best = series;
          }
        }
        if (bestScore > 20) break;
      }
      if (best.length > 0) out[key] = best;
    }

    return out;
  }

  public async search(query: string, limit = 20): Promise<{ tokens: TokenStatsDTO[]; pairs: PairDTO[] }> {
    const q = query.trim().toLowerCase();
    if (!q) return { tokens: [], pairs: [] };

    const cacheKey = `${q}|${limit}`;
    const nowMs = Date.now();
    const cached = this.searchCache.get(cacheKey);
    if (cached && nowMs - cached.at < this.searchCacheTtlMs) return cached.value;

    const isAddress = /^0x[0-9a-f]{40}$/.test(q);
    // Pull a wider candidate set so market-cap re-ranking isn't clipped by the
    // SQL order (exact symbol / recency), then sort and slice to `limit`.
    const candidates = await this.repos.tokens.search(q, Math.max(limit * 5, 100));
    // Score from the token_listings rollup — the old path ran buildTokenStats
    // (pairs.listByToken + pairLiquidity per pair) for every candidate, i.e.
    // hundreds of sequential queries per keystroke. Candidates absent from the
    // rollup (unlisted / no listable pool) keep a metadata-only row: they'd
    // score zero volume/liquidity in the old ranking anyway.
    const listings = await this.repos.tokenListings.getMany(candidates.map((t) => t.address));
    const listedRows: TokenListingRow[] = [];
    for (const t of candidates) {
      const row = listings.get(t.address.toLowerCase());
      if (row) listedRows.push(row);
    }
    const statsByAddr = new Map(
      (await this.tokenStatsFromListings(listedRows)).map((d) => [d.address, d]),
    );
    const scored = candidates.map(
      (t) => statsByAddr.get(t.address.toLowerCase()) ?? this.tokenStatsPlaceholder(t),
    );
    const tokens = scored
      .sort((a, b) => {
        // Exact contract matches always win when the query is a full address.
        if (isAddress) {
          const aExact = a.address.toLowerCase() === q ? 1 : 0;
          const bExact = b.address.toLowerCase() === q ? 1 : 0;
          if (aExact !== bExact) return bExact - aExact;
        }
        const mcapDiff = (b.marketCapUsd ?? 0) - (a.marketCapUsd ?? 0);
        if (mcapDiff !== 0) return mcapDiff;
        // Tie-break: exact symbol match, then liquidity, then volume.
        const aSym = a.symbol.toLowerCase() === q ? 1 : 0;
        const bSym = b.symbol.toLowerCase() === q ? 1 : 0;
        if (aSym !== bSym) return bSym - aSym;
        const liqDiff = (b.liquidityUsd ?? 0) - (a.liquidityUsd ?? 0);
        if (liqDiff !== 0) return liqDiff;
        return b.volume24hUsd - a.volume24hUsd;
      })
      .slice(0, limit);

    const pairs: PairDTO[] = [];
    if (isAddress) {
      const pair = await this.pair(q);
      if (pair) pairs.push(pair);
    }

    const value = { tokens, pairs };
    if (this.searchCache.size >= this.searchCacheMax) {
      for (const [k, v] of this.searchCache) {
        if (nowMs - v.at >= this.searchCacheTtlMs) this.searchCache.delete(k);
      }
    }
    this.searchCache.set(cacheKey, { at: nowMs, value });
    return value;
  }
}
