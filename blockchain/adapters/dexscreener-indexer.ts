import type {
  IndexerPort,
  FetchPoolsOptions,
  FetchCandlesOptions,
  PremiumTransferCheck,
  BridgeTx,
  DefiPoolDto,
  WalletTx,
} from "../interfaces/indexer-port";
import type { Pool } from "../types/pool";
import type { Trade } from "../types/trade";
import type { Candle } from "../types/candle";
import type { Launch } from "../types/launch";
import type { TokenInfo } from "../types/token";
import { fetchNoxaLaunches, type NoxaLaunchConfig } from "./noxa-launches";
import { env } from "@/lib/env";
import { fetchTokenLogosFromChain } from "@/lib/token-logo";
import { knownTokenLogo, ETH_LOGO } from "@/lib/known-token-logos";
import type { Address } from "viem";
import {
  fetchPoolSwapLogs,
  formatTokenAmount,
  readPairTokens,
} from "./blockscout";

const BASE = "https://api.dexscreener.com";
const GECKO_BASE = "https://api.geckoterminal.com/api/v2";

/** GeckoTerminal OHLCV only accepts minute 1/5/15, hour 1/4/12 and day 1 aggregates. */
function mapIntervalToGecko(interval: FetchCandlesOptions["interval"]): {
  timeframe: "minute" | "hour" | "day";
  aggregate: number;
} {
  switch (interval) {
    case "1m":
      return { timeframe: "minute", aggregate: 1 };
    case "5m":
      return { timeframe: "minute", aggregate: 5 };
    case "15m":
      return { timeframe: "minute", aggregate: 15 };
    case "1h":
      return { timeframe: "hour", aggregate: 1 };
    case "4h":
      return { timeframe: "hour", aggregate: 4 };
    case "1d":
      return { timeframe: "day", aggregate: 1 };
    default: {
      const _exhaustive: never = interval;
      throw new Error(`Unsupported candle interval: ${_exhaustive}`);
    }
  }
}

async function geckoJson<T>(path: string): Promise<T | null> {
  try {
    const res = await fetch(`${GECKO_BASE}${path}`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch (e) {
    console.warn(`[DexScreenerIndexer/Gecko] ${path} failed:`, e);
    return null;
  }
}

/** DexScreener pair payload (subset we use). */
interface DsToken {
  address: string;
  name: string;
  symbol: string;
}

interface DsPair {
  chainId: string;
  dexId?: string;
  pairAddress: string;
  labels?: string[];
  baseToken: DsToken;
  quoteToken: DsToken;
  priceNative?: string;
  priceUsd?: string;
  volume?: { h24?: number; h6?: number; h1?: number; m5?: number };
  priceChange?: { h24?: number; h6?: number; h1?: number; m5?: number };
  liquidity?: { usd?: number; base?: number; quote?: number };
  fdv?: number;
  marketCap?: number;
  pairCreatedAt?: number;
  info?: { imageUrl?: string };
}

interface DsTokenRef {
  chainId: string;
  tokenAddress: string;
  icon?: string;
}

function feeFromLabels(labels?: string[]): number {
  if (!labels?.length) return 3000;
  for (const l of labels) {
    const pct = l.match(/^(\d+(?:\.\d+)?)%$/i);
    if (pct) return Math.round(parseFloat(pct[1]) * 10_000);
  }
  // Uniswap V2 pairs are fixed 0.3%
  if (labels.includes("v2")) return 3000;
  if (labels.includes("v3")) return 3000;
  if (labels.includes("v4")) return 3000;
  return 3000;
}

/** Human-readable AMM version from DexScreener labels (v2 / v3 / v4). */
function versionFromLabels(labels?: string[]): string | null {
  if (!labels?.length) return null;
  if (labels.includes("v4")) return "V4";
  if (labels.includes("v3")) return "V3";
  if (labels.includes("v2")) return "V2";
  return null;
}

function tokenAddrFromGeckoId(
  id: string | undefined,
  network: string
): string | null {
  if (!id) return null;
  const prefix = `${network}_`;
  const addr = id.toLowerCase().startsWith(prefix.toLowerCase())
    ? id.slice(prefix.length)
    : id.includes("_")
      ? id.split("_").slice(1).join("_")
      : id;
  if (!/^0x[a-fA-F0-9]{40}$/.test(addr) || /^0x0{40}$/i.test(addr)) return null;
  return addr;
}

function parseGeckoPoolName(name: string | undefined): {
  base: string;
  quote: string;
} {
  const parts = (name ?? "TOKEN / TOKEN")
    .split("/")
    .map((s) => s.trim().replace(/\s+\d+(\.\d+)?%\s*$/i, "").trim());
  return {
    base: parts[0] || "TOKEN",
    quote: parts[1] || "TOKEN",
  };
}

type GeckoPoolRow = {
  attributes?: {
    name?: string;
    address?: string;
    base_token_price_usd?: string;
    fdv_usd?: string;
    market_cap_usd?: string;
    reserve_in_usd?: string;
    volume_usd?: { h24?: string; h6?: string; h1?: string };
    price_change_percentage?: { h24?: string };
  };
  relationships?: {
    base_token?: { data?: { id?: string } };
    quote_token?: { data?: { id?: string } };
    dex?: { data?: { id?: string } };
  };
};

function versionFromGeckoDexId(dexId: string | undefined): string | null {
  if (!dexId) return null;
  const lower = dexId.toLowerCase();
  if (lower.includes("v4")) return "V4";
  if (lower.includes("v3")) return "V3";
  if (lower.includes("v2") || lower.includes("uniswap_v2") || lower.includes("pancake"))
    return "V2";
  return null;
}

function mapGeckoPoolToPool(row: GeckoPoolRow, network: string): Pool | null {
  const attrs = row.attributes;
  const poolAddr = attrs?.address;
  const baseAddr = tokenAddrFromGeckoId(
    row.relationships?.base_token?.data?.id,
    network
  );
  const quoteAddr = tokenAddrFromGeckoId(
    row.relationships?.quote_token?.data?.id,
    network
  );
  if (!poolAddr || !baseAddr) return null;

  const { base, quote } = parseGeckoPoolName(attrs?.name);
  const priceUsd =
    attrs?.base_token_price_usd != null
      ? Number(attrs.base_token_price_usd)
      : null;
  const mcap =
    attrs?.market_cap_usd != null
      ? Number(attrs.market_cap_usd)
      : attrs?.fdv_usd != null
        ? Number(attrs.fdv_usd)
        : null;
  const dexRelId = row.relationships?.dex?.data?.id;
  const poolVersion = versionFromGeckoDexId(dexRelId);

  return {
    pool_name: poolAddr,
    pool_hash: poolAddr,
    token0: base,
    token1: quoteAddr ? quote : quote || "TOKEN",
    fee: 3000,
    tvl_usd:
      attrs?.reserve_in_usd != null ? Number(attrs.reserve_in_usd) : null,
    volume_24h_usd:
      attrs?.volume_usd?.h24 != null ? Number(attrs.volume_usd.h24) : null,
    volume_7d_usd: null,
    apr_24h: null,
    price_token1_per_token0: null,
    token0_asset_id: baseAddr,
    token1_asset_id: quoteAddr,
    token0_image: knownTokenLogo(baseAddr, base),
    token1_image: knownTokenLogo(quoteAddr, quote),
    token0_amount: null,
    token1_amount: null,
    updated_at: new Date().toISOString(),
    price_usd: priceUsd,
    price_change_24h:
      attrs?.price_change_percentage?.h24 != null
        ? Number(attrs.price_change_percentage.h24)
        : null,
    dex_id: dexRelId ?? null,
    pool_version: poolVersion,
    fdv_usd: attrs?.fdv_usd != null ? Number(attrs.fdv_usd) : null,
    market_cap_usd: mcap,
  };
}

function mapPairToPool(pair: DsPair): Pool {
  const base = pair.baseToken;
  const quote = pair.quoteToken;
  const pairAddr = pair.pairAddress;
  return {
    pool_name: pairAddr,
    pool_hash: pairAddr,
    token0: base.symbol || base.name || "TOKEN",
    token1: quote.symbol || quote.name || "TOKEN",
    fee: feeFromLabels(pair.labels),
    tvl_usd: pair.liquidity?.usd ?? null,
    volume_24h_usd: pair.volume?.h24 ?? null,
    volume_7d_usd: null,
    apr_24h: null,
    price_token1_per_token0:
      pair.priceNative != null ? Number(pair.priceNative) : null,
    token0_asset_id: base.address,
    token1_asset_id: quote.address,
    // DexScreener pair image is always the *base* token logo — never apply to quote
    token0_image:
      pair.info?.imageUrl ?? knownTokenLogo(base.address, base.symbol) ?? null,
    token1_image: knownTokenLogo(quote.address, quote.symbol) ?? null,
    token0_amount: pair.liquidity?.base ?? null,
    token1_amount: pair.liquidity?.quote ?? null,
    updated_at: new Date().toISOString(),
    // passthrough extras used by price-changes / UI
    price_usd: pair.priceUsd != null ? Number(pair.priceUsd) : null,
    price_change_24h: pair.priceChange?.h24 ?? null,
    dex_id: pair.dexId ?? null,
    labels: pair.labels ?? null,
    pool_version: versionFromLabels(pair.labels),
    fdv_usd: pair.fdv ?? null,
    market_cap_usd: pair.marketCap ?? null,
  };
}

function mapPairToToken(pair: DsPair): TokenInfo {
  const t = pair.baseToken;
  return {
    address: t.address,
    symbol: t.symbol,
    name: t.name,
    decimals: 18,
    image: pair.info?.imageUrl ?? null,
    priceUsd: pair.priceUsd != null ? Number(pair.priceUsd) : null,
  };
}

async function getJson<T>(path: string): Promise<T | null> {
  try {
    const res = await fetch(`${BASE}${path}`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch (e) {
    console.warn(`[DexScreenerIndexer] ${path} failed:`, e);
    return null;
  }
}

function isAddressLike(q: string): boolean {
  return /^0x[a-fA-F0-9]{40}$/.test(q.trim()) || /^0x[a-fA-F0-9]{64}$/.test(q.trim());
}

/**
 * Indexer backed by the public DexScreener API (no API key).
 * Filters all results to the configured chainId (e.g. "robinhood").
 *
 * Covers: pools list, pair lookup, search, token metadata, price changes,
 * OHLCV candles (via GeckoTerminal), and launches (NOXA Fun + Gecko new pools).
 * TODO: trades / bridges need Swap-event indexing or a dedicated feed.
 */
export class DexScreenerIndexer implements IndexerPort {
  private poolsCache: { at: number; pools: Pool[] } | null = null;
  private launchesCache: { at: number; launches: Launch[] } | null = null;
  private readonly cacheTtlMs = 45_000;
  private readonly launchesCacheTtlMs = 60_000;

  constructor(private readonly chainId: string) {}

  private filterChain(pairs: DsPair[] | null | undefined): DsPair[] {
    if (!pairs?.length) return [];
    return pairs.filter(
      (p) => p.chainId?.toLowerCase() === this.chainId.toLowerCase()
    );
  }

  private async searchPairs(q: string): Promise<DsPair[]> {
    const data = await getJson<{ pairs?: DsPair[] }>(
      `/latest/dex/search?q=${encodeURIComponent(q)}`
    );
    return this.filterChain(data?.pairs);
  }

  private async pairsByToken(tokenAddress: string): Promise<DsPair[]> {
    const data = await getJson<DsPair[]>(
      `/token-pairs/v1/${encodeURIComponent(this.chainId)}/${encodeURIComponent(tokenAddress)}`
    );
    return this.filterChain(Array.isArray(data) ? data : []);
  }

  private async pairByAddress(pairAddress: string): Promise<DsPair | null> {
    const data = await getJson<{ pairs?: DsPair[]; pair?: DsPair }>(
      `/latest/dex/pairs/${encodeURIComponent(this.chainId)}/${encodeURIComponent(pairAddress)}`
    );
    if (data?.pair && data.pair.chainId === this.chainId) return data.pair;
    const fromList = this.filterChain(data?.pairs);
    return fromList[0] ?? null;
  }

  private pickBestPair(pairs: DsPair[]): DsPair | null {
    if (!pairs.length) return null;
    return [...pairs].sort(
      (a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0) ||
        (b.volume?.h24 ?? 0) - (a.volume?.h24 ?? 0)
    )[0];
  }

  private async discoverTokenAddresses(): Promise<string[]> {
    const [profiles, boosts, geckoTop, geckoNew] = await Promise.all([
      getJson<DsTokenRef[]>("/token-profiles/latest/v1"),
      getJson<DsTokenRef[]>("/token-boosts/top/v1"),
      geckoJson<{
        data?: { relationships?: { base_token?: { data?: { id?: string } } } }[];
      }>(`/networks/${encodeURIComponent(this.chainId)}/pools?page=1`),
      geckoJson<{
        data?: { relationships?: { base_token?: { data?: { id?: string } } } }[];
      }>(`/networks/${encodeURIComponent(this.chainId)}/new_pools?page=1`),
    ]);

    const ids = new Set<string>();

    const addGeckoTokens = (
      payload:
        | {
            data?: {
              relationships?: { base_token?: { data?: { id?: string } } };
            }[];
          }
        | null
    ) => {
      for (const row of payload?.data ?? []) {
        const id = row.relationships?.base_token?.data?.id;
        if (!id) continue;
        const prefix = `${this.chainId}_`;
        const addr = id.toLowerCase().startsWith(prefix.toLowerCase())
          ? id.slice(prefix.length)
          : id.includes("_")
            ? id.split("_").slice(1).join("_")
            : id;
        if (/^0x[a-fA-F0-9]{40}$/.test(addr) && !/^0x0{40}$/i.test(addr)) {
          ids.add(addr);
        }
      }
    };
    addGeckoTokens(geckoTop);
    addGeckoTokens(geckoNew);

    for (const list of [profiles, boosts]) {
      if (!Array.isArray(list)) continue;
      for (const t of list) {
        if (t.chainId?.toLowerCase() === this.chainId.toLowerCase() && t.tokenAddress) {
          ids.add(t.tokenAddress);
        }
      }
    }

    // Seed searches to surface high-volume Robinhood pairs DexScreener indexes
    const seedQueries = [
      "WETH",
      "ETH",
      "USDC",
      "USDG",
      "CASHCAT",
      "HOODRAT",
      this.chainId,
      "hood",
    ];
    const seedResults = await Promise.all(seedQueries.map((q) => this.searchPairs(q)));
    for (const pairs of seedResults) {
      for (const p of pairs) {
        if (p.baseToken?.address) ids.add(p.baseToken.address);
        if (p.quoteToken?.address && !/^0x0{40}$/i.test(p.quoteToken.address)) {
          ids.add(p.quoteToken.address);
        }
      }
    }

    // Always include wrapped native so WETH pairs are discoverable via token-pairs
    if (env.WRAPPED_NATIVE_ADDRESS) {
      ids.add(env.WRAPPED_NATIVE_ADDRESS);
    }

    return [...ids];
  }

  private async buildPoolUniverse(): Promise<Pool[]> {
    if (this.poolsCache && Date.now() - this.poolsCache.at < this.cacheTtlMs) {
      return this.poolsCache.pools;
    }

    const tokenAddresses = await this.discoverTokenAddresses();
    const byPair = new Map<string, DsPair>();

    // Bound concurrency to respect DexScreener rate limits (~300/min)
    const batchSize = 8;
    for (let i = 0; i < tokenAddresses.length; i += batchSize) {
      const batch = tokenAddresses.slice(i, i + batchSize);
      const results = await Promise.all(batch.map((addr) => this.pairsByToken(addr)));
      for (const pairs of results) {
        const best = this.pickBestPair(pairs);
        if (best?.pairAddress) byPair.set(best.pairAddress.toLowerCase(), best);
        // Also keep secondary high-volume pairs (top 2)
        const sorted = [...pairs].sort(
          (a, b) => (b.volume?.h24 ?? 0) - (a.volume?.h24 ?? 0)
        );
        for (const p of sorted.slice(0, 2)) {
          if (p.pairAddress) byPair.set(p.pairAddress.toLowerCase(), p);
        }
      }
    }

    let pools = [...byPair.values()]
      .map(mapPairToPool)
      .sort(
        (a, b) =>
          (Number(b.volume_24h_usd) || 0) - (Number(a.volume_24h_usd) || 0)
      );

    // DexScreener often 429s — fall back to GeckoTerminal ranked pools
    if (pools.length === 0) {
      pools = await this.fetchPoolsFromGecko();
    } else {
      // Merge any high-rank Gecko pools DexScreener missed
      const gecko = await this.fetchPoolsFromGecko();
      if (gecko.length > 0) {
        const seen = new Set(pools.map((p) => (p.pool_hash || p.pool_name).toLowerCase()));
        for (const g of gecko) {
          const key = (g.pool_hash || g.pool_name).toLowerCase();
          if (!seen.has(key)) {
            pools.push(g);
            seen.add(key);
          }
        }
        pools.sort(
          (a, b) =>
            (Number(b.volume_24h_usd) || 0) - (Number(a.volume_24h_usd) || 0)
        );
      }
    }

    // Never pin an empty universe (rate-limit recovery)
    if (pools.length > 0) {
      this.poolsCache = { at: Date.now(), pools };
    }
    return pools;
  }

  private async fetchPoolsFromGecko(): Promise<Pool[]> {
    const pages = await Promise.all([
      geckoJson<{ data?: GeckoPoolRow[] }>(
        `/networks/${encodeURIComponent(this.chainId)}/pools?page=1`
      ),
      geckoJson<{ data?: GeckoPoolRow[] }>(
        `/networks/${encodeURIComponent(this.chainId)}/pools?page=2`
      ),
    ]);
    const out: Pool[] = [];
    const seen = new Set<string>();
    for (const page of pages) {
      for (const row of page?.data ?? []) {
        const mapped = mapGeckoPoolToPool(row, this.chainId);
        if (!mapped) continue;
        const key = mapped.pool_name.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(mapped);
      }
    }
    return out;
  }

  async fetchPools(options?: FetchPoolsOptions): Promise<Pool[]> {
    let pools = await this.buildPoolUniverse();
    if (options?.token0) {
      const t = options.token0.toLowerCase();
      pools = pools.filter(
        (p) =>
          p.token0.toLowerCase() === t ||
          p.token0_asset_id?.toLowerCase() === t
      );
    }
    if (options?.token1) {
      const t = options.token1.toLowerCase();
      pools = pools.filter(
        (p) =>
          p.token1.toLowerCase() === t ||
          p.token1_asset_id?.toLowerCase() === t
      );
    }
    const limit = options?.limit ?? 100;
    return pools.slice(0, limit);
  }

  async fetchPoolById(poolId: string): Promise<Pool | null> {
    const id = poolId.trim();
    let pool: Pool | null = null;
    // Pair address lookup
    if (isAddressLike(id) || id.startsWith("0x")) {
      const pair = await this.pairByAddress(id);
      if (pair) pool = mapPairToPool(pair);
      if (!pool) {
        // Might be a token address — take best pair
        const tokenPairs = await this.pairsByToken(id);
        const best = this.pickBestPair(tokenPairs);
        if (best) pool = mapPairToPool(best);
      }
      // DexScreener often 429s under load — Gecko single-pool is a reliable fallback
      if (!pool) {
        const gecko = await geckoJson<{ data?: GeckoPoolRow }>(
          `/networks/${encodeURIComponent(this.chainId)}/pools/${encodeURIComponent(id)}`
        );
        if (gecko?.data) {
          pool = mapGeckoPoolToPool(gecko.data, this.chainId);
        }
      }
    }

    if (!pool) {
      const cached = await this.buildPoolUniverse();
      pool =
        cached.find(
          (p) =>
            p.pool_name.toLowerCase() === id.toLowerCase() ||
            p.pool_hash?.toLowerCase() === id.toLowerCase()
        ) ?? null;
    }

    return pool;
  }

  async fetchPoolTrades(poolId: string, limit = 50): Promise<Trade[]> {
    const poolAddress = poolId.trim();
    if (!poolAddress || !/^0x[a-fA-F0-9]{40}$/i.test(poolAddress)) return [];

    const capped = Math.min(Math.max(limit, 1), 100);
    const [pool, uniTokens, swaps] = await Promise.all([
      this.fetchPoolById(poolAddress),
      readPairTokens(poolAddress),
      fetchPoolSwapLogs(poolAddress, capped),
    ]);
    if (!swaps.length || !uniTokens) return [];

    const uni0 = uniTokens.token0.toLowerCase();
    const uni1 = uniTokens.token1.toLowerCase();
    const weth = (env.WRAPPED_NATIVE_ADDRESS ?? "").toLowerCase();

    // Display token0 = project/base, token1 = quote (matches pair page / DexScreener).
    // Uniswap V2 token0/token1 are address-sorted and often opposite (WETH first).
    let base = (pool?.token0_asset_id ?? "").toLowerCase();
    let quote = (pool?.token1_asset_id ?? "").toLowerCase();
    if (!base || !quote || (base !== uni0 && base !== uni1)) {
      if (weth && uni0 === weth) {
        base = uni1;
        quote = uni0;
      } else if (weth && uni1 === weth) {
        base = uni0;
        quote = uni1;
      } else {
        base = uni0;
        quote = uni1;
      }
    } else if (quote !== uni0 && quote !== uni1) {
      quote = base === uni0 ? uni1 : uni0;
    }

    return swaps.map((s) => {
      const netUni0 = formatTokenAmount(s.amount0In - s.amount0Out);
      const netUni1 = formatTokenAmount(s.amount1In - s.amount1Out);
      const amt0 = base === uni0 ? netUni0 : netUni1;
      const amt1 = quote === uni0 ? netUni0 : netUni1;
      // Buy base = base leaves the pool (trader receives base)
      const isBuy = amt0 < 0;
      return {
        block_number: s.blockNumber,
        tx_number: s.txHash,
        created_at: s.timestamp,
        sender: s.sender,
        recipient: s.to,
        tx_type: "swap",
        tx_subtype: isBuy ? "buy" : "sell",
        swap_token_0_amt: amt0,
        swap_token_1_amt: amt1,
        swap_token_0_asset_id: pool?.token0_asset_id ?? base,
        swap_token_1_asset_id: pool?.token1_asset_id ?? quote,
        swap_token_0_name: pool?.token0 ?? null,
        swap_token_1_name: pool?.token1 ?? null,
        swap_token_0_image: pool?.token0_image ?? null,
        swap_token_1_image: pool?.token1_image ?? null,
        usd_volume: null,
        // Pool identity so the UI can deep-link to the pair page.
        _pool_address: poolAddress,
      };
    });
  }

  async fetchRecentTrades(limit = 50, _sinceHours?: number, _minUsd?: number): Promise<Trade[]> {
    // Keep this light — polling /api/live-trades must not fan out to many
    // upstream APIs (that was rate-limiting DexScreener and causing pair 404s).
    const capped = Math.min(Math.max(limit, 1), 50);
    const pools = await this.fetchPools({ limit: 3 });
    const batches = await Promise.all(
      pools.slice(0, 3).map((p) => {
        const addr = p.pool_hash || p.pool_name;
        if (!/^0x[a-fA-F0-9]{40}$/i.test(addr)) return Promise.resolve([]);
        return this.fetchPoolTrades(addr, 10).catch(() => []);
      })
    );
    const merged = batches.flat();
    merged.sort(
      (a, b) =>
        new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
    );
    return merged.slice(0, capped);
  }

  async fetchCandles(options: FetchCandlesOptions): Promise<Candle[]> {
    const poolAddress = options.poolId.trim();
    if (!poolAddress) return [];

    const { timeframe, aggregate } = mapIntervalToGecko(options.interval);
    const limit = Math.min(options.limit ?? 200, 1000);
    const path =
      `/networks/${encodeURIComponent(this.chainId)}/pools/${encodeURIComponent(poolAddress)}` +
      `/ohlcv/${timeframe}?aggregate=${aggregate}&limit=${limit}&currency=usd`;

    const data = await geckoJson<{
      data?: { attributes?: { ohlcv_list?: unknown[] } };
    }>(path);

    const raw = data?.data?.attributes?.ohlcv_list;
    if (!Array.isArray(raw) || raw.length === 0) return [];

    const candles: Candle[] = [];
    for (const row of raw) {
      if (!Array.isArray(row) || row.length < 5) continue;
      const time = Number(row[0]);
      const open = Number(row[1]);
      const high = Number(row[2]);
      const low = Number(row[3]);
      const close = Number(row[4]);
      const volume = row[5] != null ? Number(row[5]) : undefined;
      if (![time, open, high, low, close].every((n) => Number.isFinite(n))) continue;
      candles.push({ time, open, high, low, close, volume });
    }

    // GeckoTerminal often returns newest-first; chart needs ascending time
    candles.sort((a, b) => a.time - b.time);
    return candles;
  }

  async fetchLaunches(): Promise<Launch[]> {
    if (
      this.launchesCache &&
      Date.now() - this.launchesCache.at < this.launchesCacheTtlMs
    ) {
      return this.launchesCache.launches;
    }

    const rpcUrl = env.RPC_URL;
    const factory = env.LAUNCH_FACTORY_ADDRESS as Address | undefined;
    if (!rpcUrl || !factory) {
      console.warn(
        "[DexScreenerIndexer] fetchLaunches skipped — set RPC_URL and LAUNCH_FACTORY_ADDRESS"
      );
      return [];
    }

    const wrapped =
      (env.WRAPPED_NATIVE_ADDRESS as Address | undefined) ??
      ("0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73" as Address);

    const config: NoxaLaunchConfig = {
      rpcUrl,
      factoryAddress: factory,
      wrappedNative: wrapped,
      graduationTargetEth: env.LAUNCH_GRADUATION_TARGET_ETH,
      launchpadBaseUrl: env.LAUNCHPAD_URL || "https://fun.noxa.fi/rh",
      lookbackBlocks: env.LAUNCH_LOOKBACK_BLOCKS,
      limit: 48,
      chunkSize: 12_000,
    };

    try {
      const launches = await fetchNoxaLaunches(config, {
        chainId: this.chainId,
        includeGeckoNewPools: true,
      });
      this.launchesCache = { at: Date.now(), launches };
      return launches;
    } catch (e) {
      console.warn("[DexScreenerIndexer] fetchLaunches failed:", e);
      // Stamp the FAILURE too: without this, a polling page on a degraded
      // backend relaunched the multi-million-block on-chain scan on every
      // cache miss, indefinitely. One attempt per cache window, success or not.
      this.launchesCache = { at: Date.now(), launches: this.launchesCache?.launches ?? [] };
      return this.launchesCache.launches;
    }
  }

  async fetchLaunchpadStatus(): Promise<Record<string, string>> {
    return {
      launchpad: env.LAUNCHPAD_URL || "https://fun.noxa.fi/rh",
      factory: env.LAUNCH_FACTORY_ADDRESS || "",
      graduation_target_eth: String(env.LAUNCH_GRADUATION_TARGET_ETH),
    };
  }

  async fetchBridgeTransactions(_sinceHours?: number, _limit?: number): Promise<BridgeTx[]> {
    return [];
  }

  async fetchDefiPools(): Promise<DefiPoolDto[]> {
    const pools = await this.fetchPools({ limit: 50 });
    return pools.map((p) => {
      const tvl = Number(p.tvl_usd) || 0;
      const volume24h = Number(p.volume_24h_usd) || 0;
      const fee = Number(p.fee) || 3000;
      return {
        poolName: `${p.token0}/${p.token1}`,
        poolHash: p.pool_hash ?? p.pool_name,
        token0: p.token0,
        token1: p.token1,
        token0Address: p.token0_asset_id ?? "",
        token1Address: p.token1_asset_id ?? "",
        token0Decimals: 18,
        token1Decimals: 18,
        token0Image: p.token0_image ?? null,
        token1Image: p.token1_image ?? null,
        fee,
        version: "v2" as const,
        factory: "",
        tvl,
        volume24h,
        volume30d: 0,
        apr:
          tvl > 0 && volume24h > 0
            ? (volume24h * (fee / 1_000_000) * 365 * 100) / tvl
            : 0,
        reserve0: Number(p.token0_amount) || 0,
        reserve1: Number(p.token1_amount) || 0,
      };
    });
  }

  async fetchTokenMetadata(ids: string[]): Promise<Record<string, TokenInfo>> {
    const out: Record<string, TokenInfo> = {};
    if (ids.length === 0) return out;

    const wrapped = env.WRAPPED_NATIVE_ADDRESS?.toLowerCase();

    // Prefer cached pool universe first (only when the id is the *base* token)
    const pools = await this.buildPoolUniverse();
    for (const id of ids) {
      const lower = id.toLowerCase();
      const known = knownTokenLogo(id);
      if (known) {
        const asBase = pools.find((p) => p.token0_asset_id?.toLowerCase() === lower);
        const asQuote = pools.find((p) => p.token1_asset_id?.toLowerCase() === lower);
        const sym =
          asBase?.token0 ??
          asQuote?.token1 ??
          (wrapped && lower === wrapped ? "WETH" : "TOKEN");
        out[id] = {
          address: id,
          symbol: sym,
          name: sym === "WETH" ? "Wrapped Ether" : sym === "USDG" ? "Global Dollar" : sym,
          decimals: 18,
          image: known,
          priceUsd:
            asBase &&
            (asBase as Pool & { price_usd?: number | null }).price_usd != null
              ? Number((asBase as Pool & { price_usd?: number | null }).price_usd)
              : sym === "USDG" || sym === "USDC" || sym === "USDT"
                ? 1
                : null,
        };
        continue;
      }
      const asBase = pools.find(
        (p) => p.token0_asset_id?.toLowerCase() === lower
      );
      if (asBase) {
        out[id] = {
          address: asBase.token0_asset_id ?? id,
          symbol: asBase.token0,
          name: asBase.token0,
          decimals: 18,
          image:
            asBase.token0_image ?? knownTokenLogo(id, asBase.token0) ?? null,
          priceUsd:
            (asBase as Pool & { price_usd?: number | null }).price_usd != null
              ? Number((asBase as Pool & { price_usd?: number | null }).price_usd)
              : null,
        };
      }
    }

    // Fetch missing via token-pairs — only take image/price when id is the base token
    const missing = ids.filter((id) => !out[id] && isAddressLike(id));
    await Promise.all(
      missing.map(async (id) => {
        const pairs = await this.pairsByToken(id);
        const asBase = pairs.find(
          (p) => p.baseToken.address.toLowerCase() === id.toLowerCase()
        );
        if (asBase) {
          const mapped = mapPairToToken(asBase);
          out[id] = {
            ...mapped,
            image: mapped.image ?? knownTokenLogo(id, mapped.symbol),
          };
          return;
        }
        // Token only appears as quote (e.g. WETH) — never use pair.info.imageUrl
        const any = this.pickBestPair(pairs);
        if (!any) return;
        const isQuote =
          any.quoteToken.address.toLowerCase() === id.toLowerCase();
        const symbol = isQuote ? any.quoteToken.symbol : any.baseToken.symbol;
        out[id] = {
          address: id,
          symbol,
          name: isQuote ? any.quoteToken.name : any.baseToken.name,
          decimals: 18,
          image: knownTokenLogo(id, symbol) ?? (wrapped && id.toLowerCase() === wrapped ? ETH_LOGO : null),
          priceUsd: null,
        };
      })
    );

    const needLogo = ids.filter((id) => {
      if (!isAddressLike(id)) return false;
      const info = out[id];
      return !info?.image;
    });
    if (needLogo.length && env.RPC_URL) {
      const logos = await fetchTokenLogosFromChain(
        env.RPC_URL,
        needLogo as Address[]
      );
      for (const id of needLogo) {
        const url = logos.get(id.toLowerCase());
        if (!url) continue;
        const prev = out[id];
        if (prev) {
          out[id] = { ...prev, image: url };
        } else {
          out[id] = {
            address: id,
            symbol: "TOKEN",
            name: "Token",
            decimals: 18,
            image: url,
            priceUsd: null,
          };
        }
      }
    }

    return out;
  }

  async search(query: string): Promise<{ pools: Pool[]; tokens: TokenInfo[] }> {
    const q = query.trim();
    if (!q) return { pools: [], tokens: [] };

    let pairs: DsPair[] = [];

    if (isAddressLike(q)) {
      // Token or pair address
      const [asPair, asToken] = await Promise.all([
        this.pairByAddress(q),
        this.pairsByToken(q),
      ]);
      if (asPair) pairs.push(asPair);
      pairs.push(...asToken);
      // Also search in case it's indexed differently
      const searched = await this.searchPairs(q);
      pairs.push(...searched);
    } else {
      pairs = await this.searchPairs(q);
    }

    // Dedupe
    const byAddr = new Map<string, DsPair>();
    for (const p of pairs) {
      if (!p.pairAddress) continue;
      byAddr.set(p.pairAddress.toLowerCase(), p);
    }
    const unique = [...byAddr.values()].sort(
      (a, b) => (b.volume?.h24 ?? 0) - (a.volume?.h24 ?? 0)
    );

    const pools = unique.map(mapPairToPool);
    const tokensByAddr = new Map<string, TokenInfo>();
    for (const p of unique) {
      const t = mapPairToToken(p);
      if (!tokensByAddr.has(t.address.toLowerCase())) {
        tokensByAddr.set(t.address.toLowerCase(), t);
      }
    }

    return { pools, tokens: [...tokensByAddr.values()] };
  }

  async fetchWalletTransactions(
    _address: string,
    _page?: number,
    _size?: number
  ): Promise<WalletTx[]> {
    return [];
  }

  async fetchTokenHoldings(_address: string): Promise<string[]> {
    return [];
  }

  async checkPremiumTransfers(_params: PremiumTransferCheck): Promise<{
    isPremium: boolean;
    totalSent: number;
  }> {
    return { isPremium: false, totalSent: 0 };
  }

  async fetchPriceChanges(ids: string[]): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    if (ids.length === 0) return out;

    const pools = await this.buildPoolUniverse();
    for (const id of ids) {
      const lower = id.toLowerCase();
      const pool = pools.find((p) => p.token0_asset_id?.toLowerCase() === lower);
      const change = pool
        ? (pool as Pool & { price_change_24h?: number | null }).price_change_24h
        : null;
      if (change != null && Number.isFinite(Number(change))) {
        out[id] = Number(change);
      }
    }

    const missing = ids.filter((id) => out[id] == null && isAddressLike(id));
    await Promise.all(
      missing.map(async (id) => {
        const pairs = await this.pairsByToken(id);
        const best = this.pickBestPair(pairs);
        const change = best?.priceChange?.h24;
        if (change != null) out[id] = change;
      })
    );

    return out;
  }
}
