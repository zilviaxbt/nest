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
import { env } from "@/lib/env";
import { proxiedImageUrl } from "@/lib/img-proxy";
import { nestApiHeaders } from "@/lib/http/nest-api";
import { knownTokenLogo } from "@/lib/known-token-logos";
import { fetchDexscreenerLogos, LogoCache } from "@/lib/dexscreener-logo";

/* ---------- Backend DTO shapes (see backend/src/api/AnalyticsService.ts) ---------- */

interface NestToken {
  address: string;
  symbol: string;
  name: string;
  decimals: number;
  logoUrl?: string | null;
  priceUsd?: number | null;
  marketCapUsd?: number | null;
  liquidityUsd?: number | null;
  volume24hUsd?: number | null;
}

interface NestPair {
  address: string;
  factory: string;
  createdBlock: number;
  version?: "v2" | "v3" | "v4";
  base: NestToken;
  quote: NestToken;
  reserveBase: number;
  reserveQuote: number;
  priceNative: number | null;
  priceUsd: number | null;
  marketCapUsd: number | null;
  liquidityUsd: number | null;
  liquidityNative: number | null;
  volume24hUsd: number;
  volume24hNative: number;
  txns24h: number;
  /** Hundredths of a basis point (3000 = 0.30%); null when not yet recorded. */
  feeTier?: number | null;
  priceChange24h: number | null; // ratio (0.05 = +5%)
  lastTs: number;
}

/** Official Uniswap V3 factory on Robinhood Chain. */
const RH_V3_FACTORY = "0x1f7d7550b1b028f7571e69a784071f0205fd2efa";

function pairVersion(p: NestPair): "v2" | "v3" {
  if (p.version === "v3" || p.version === "v2") return p.version;
  return p.factory?.toLowerCase() === RH_V3_FACTORY ? "v3" : "v2";
}

/**
 * V4 pools live in a singleton PoolManager behind SYNTHETIC pair addresses —
 * there is no pool contract to read reserves from or mint LP against, so
 * they must never reach the DeFi LP surface. Trading them happens through
 * the pair pages/swap routing, not here.
 */
function isV4Pair(p: NestPair): boolean {
  return p.version === "v4";
}

/**
 * Uniswap fee units → estimated annualized fee APR from 24h volume.
 *
 * An unknown tier yields 0 rather than an assumed 0.30%: this feeds a number users
 * compare pools by, and a guessed APR is worse than an absent one.
 */
function estimateFeeApr(volume24h: number, tvl: number, feeUnits: number | null): number {
  if (feeUnits == null) return 0;
  if (!(tvl > 0) || !(volume24h > 0) || !(feeUnits > 0)) return 0;
  const feeRate = feeUnits / 1_000_000;
  return (volume24h * feeRate * 365 * 100) / tvl;
}

interface NestTrade {
  block: number;
  ts: number;
  txHash: string;
  logIndex: number;
  sender: string;
  recipient: string;
  side: "buy" | "sell";
  pair: string;
  base: NestToken;
  quote: NestToken;
  baseAmount: number;
  quoteAmount: number;
  priceUsd: number | null;
  amountUsd: number | null;
}

interface NestTokenStats extends NestToken {
  priceNative: number | null;
  priceUsd: number | null;
  marketCapUsd: number | null;
  liquidityUsd: number | null;
  volume24hUsd: number;
  volume24hNative: number;
  priceChange24h: number | null;
  pairs: number;
}

interface NestListedToken extends NestTokenStats {
  quote: NestToken;
  primaryPool: string;
  txns24h: number;
  lastTs: number;
}

interface NestTokenDetail extends NestTokenStats {
  pairList: NestPair[];
}

interface NestLaunch {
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
  /** Token logo when known — pad tokens carry theirs on-chain. */
  logoUrl?: string | null;
  priceUsd: number | null;
  marketCapUsd: number | null;
  liquidityUsd: number | null;
  volume24hUsd: number;
  nativeInPool: number | null;
  graduationTarget: number;
  graduationProgress: number | null;
  status: "ongoing" | "finished";
  launchpadUrl: string;
  /** Pad slug from the backend registry ("noxa", "pons", …; "unknown" if unattributed). */
  source: string;
  /** Human-readable pad name matching `source`. */
  launchpadName?: string;
  /**
   * The deployer's PRIOR track record (this launch excluded): judged outcome
   * counts, the judgeable-prior denominator (`totalPrior`), and every prior
   * launch at any age (`rawPrior`). Null only when the deployer is unknown.
   */
  deployerHistory?: {
    tier: "first-launch" | "established" | "mixed" | "high-risk";
    launches: number;
    active: number;
    inactive: number;
    collapsed: number;
    totalPrior: number;
    rawPrior: number;
  } | null;
  /** Whole seconds from the launch block to our first write; null = no receipt. */
  indexLatencySec?: number | null;
}

/**
 * True when `info` matches the fabricated stub `fetchTokenMetadata` emits for
 * addresses Nest has never indexed (symbol = address prefix, name = address,
 * decimals assumed 18). fetchTokenMetadata never returns a miss, so callers
 * that can do better for unindexed tokens (e.g. TokensService reading the
 * chain) must detect the stub shape instead of checking for absence.
 */
export function isStubTokenInfo(info: Pick<TokenInfo, "address" | "symbol" | "name">): boolean {
  const addr = info.address?.toLowerCase() ?? "";
  return (
    /^0x[a-f0-9]{40}$/.test(addr) &&
    info.name?.toLowerCase() === addr &&
    info.symbol?.toLowerCase() === addr.slice(0, 8)
  );
}

/**
 * Indexer backed by our own self-hosted Nest backend (see /backend).
 *
 * All screener data (pools, pairs, trades, candles, tokens, search, price
 * changes) is served from on-chain data we index ourselves, so the frontend
 * never touches DexScreener/CoinGecko and never gets rate-limited.
 *
 * Features not yet owned by the backend (launches, bridge, wallet history,
 * premium checks) are delegated to a fallback indexer so nothing regresses.
 */
export class NestIndexer implements IndexerPort {
  private tokensCache: { at: number; byAddr: Map<string, NestTokenStats> } | null = null;
  private readonly tokensCacheTtlMs = 10_000;
  /** DexScreener fallback logos: permanent hits, TTL'd misses, size-capped. */
  private readonly logoCache = new LogoCache();

  constructor(
    private readonly baseUrl: string,
    private readonly fallback: IndexerPort,
  ) {}

  private async getJson<T>(path: string, opts?: { noStore?: boolean }): Promise<T | null> {
    try {
      const noStore = opts?.noStore === true;
      const res = await fetch(`${this.baseUrl}${path}`, {
        headers: { Accept: "application/json", ...nestApiHeaders() },
        signal: AbortSignal.timeout(15_000),
        // Idempotent list/detail GETs may use a short Next fetch cache; live
        // trades/candles and mutating paths keep no-store.
        ...(noStore
          ? { cache: "no-store" as const }
          : { next: { revalidate: 15 } }),
      });
      if (!res.ok) return null;
      return (await res.json()) as T;
    } catch (e) {
      console.warn(`[NestIndexer] ${path} failed:`, e);
      return null;
    }
  }

  /* ---------- mappers ---------- */

  private mapPair(p: NestPair): Pool {
    const version = pairVersion(p);
    const fee = p.feeTier ?? null;
    const tvl = Number(p.liquidityUsd) || 0;
    const vol = Number(p.volume24hUsd) || 0;
    return {
      pool_name: p.address,
      pool_hash: p.address,
      token0: p.base.symbol || "TOKEN",
      token1: p.quote.symbol || "TOKEN",
      fee,
      tvl_usd: p.liquidityUsd,
      volume_24h_usd: p.volume24hUsd,
      volume_7d_usd: null,
      apr_24h: estimateFeeApr(vol, tvl, fee),
      price_token1_per_token0: p.priceNative,
      token0_asset_id: p.base.address,
      token1_asset_id: p.quote.address,
      token0_image: this.logoUrl(p.base),
      token1_image: this.logoUrl(p.quote),
      token0_amount: p.reserveBase,
      token1_amount: p.reserveQuote,
      updated_at: new Date((p.lastTs || 0) * 1000).toISOString(),
      // passthrough extras consumed by the UI / price-changes
      price_usd: p.priceUsd,
      price_change_24h: p.priceChange24h != null ? p.priceChange24h * 100 : null,
      dex_id: null,
      labels: [version],
      pool_version: version === "v3" ? "V3" : "V2",
      factory: p.factory,
      // We compute FDV (price × total supply); expose it as both since we can't
      // reliably distinguish circulating supply on-chain.
      fdv_usd: p.marketCapUsd ?? null,
      market_cap_usd: p.marketCapUsd ?? null,
      txns_24h: p.txns24h,
      created_block: p.createdBlock,
      last_ts: p.lastTs,
      _base_decimals: p.base.decimals,
      _quote_decimals: p.quote.decimals,
      _version: version,
    } as Pool;
  }

  private mapTrade(t: NestTrade): Trade {
    return {
      block_number: t.block,
      tx_number: t.txHash,
      tx_in_block: t.logIndex,
      created_at: new Date((t.ts || 0) * 1000).toISOString(),
      sender: t.sender,
      recipient: t.recipient,
      tx_type: "swap",
      tx_subtype: t.side,
      swap_token_0_amt: t.baseAmount,
      swap_token_1_amt: t.quoteAmount,
      swap_token_0_asset_id: t.base.address,
      swap_token_1_asset_id: t.quote.address,
      swap_token_0_name: t.base.symbol,
      swap_token_1_name: t.quote.symbol,
      swap_token_0_image: this.logoUrl(t.base),
      swap_token_1_image: this.logoUrl(t.quote),
      usd_volume: t.amountUsd,
      price_usd: t.priceUsd,
      // Pool identity so the UI can deep-link to the pair page.
      _pool_address: t.pair,
    };
  }

  private mapToken(t: NestTokenStats | NestToken): TokenInfo {
    const stats = t as Partial<NestTokenStats>;
    return {
      address: t.address,
      symbol: t.symbol,
      name: t.name,
      decimals: t.decimals,
      image: this.logoUrl(t),
      priceUsd: stats.priceUsd ?? null,
      marketCapUsd: stats.marketCapUsd ?? null,
    };
  }

  /** Backend-stored logo, with DexScreener + hardcoded fallbacks. */
  private logoUrl(token: { address: string; symbol?: string | null; logoUrl?: string | null }): string | null {
    // IPFS-gateway URLs re-home onto our own proxy: public gateways
    // rate-limit page-load bursts into broken images (lib/img-proxy.ts).
    if (token.logoUrl) return proxiedImageUrl(token.logoUrl);
    // A cached DexScreener miss (null) still falls through to the hardcoded
    // list — a known logo should never be hidden by a DS negative entry.
    return proxiedImageUrl(
      this.logoCache.get(token.address) || knownTokenLogo(token.address, token.symbol) || null,
    );
  }

  private mapListedToken(t: NestListedToken): Pool {
    return {
      pool_name: t.address,
      pool_hash: t.primaryPool,
      token0: t.symbol || "TOKEN",
      token1: t.quote.symbol || "WETH",
      // /listed-tokens is a token rollup and carries no pool fee tier, so there is
      // nothing truthful to put here. The pair endpoints do supply one.
      fee: null,
      tvl_usd: t.liquidityUsd,
      volume_24h_usd: t.volume24hUsd,
      volume_7d_usd: null,
      apr_24h: null,
      price_token1_per_token0: t.priceNative,
      token0_asset_id: t.address,
      token1_asset_id: t.quote.address,
      token0_image: this.logoUrl(t),
      token1_image: this.logoUrl(t.quote),
      token0_amount: null,
      token1_amount: null,
      updated_at: new Date((t.lastTs || 0) * 1000).toISOString(),
      price_usd: t.priceUsd,
      price_change_24h: t.priceChange24h != null ? t.priceChange24h * 100 : null,
      fdv_usd: t.marketCapUsd ?? null,
      market_cap_usd: t.marketCapUsd ?? null,
      rollup: true,
      pool_count: t.pairs,
      primary_pool: t.primaryPool,
      token_address: t.address,
    } as Pool;
  }

  /* ---------- pools ---------- */

  async fetchPools(options?: FetchPoolsOptions): Promise<Pool[]> {
    if (options?.rollup) {
      const sort = mapOrderToSort(options?.order);
      const limit = options?.limit ?? 100;
      // no-store: /api/pools' getOrSet is the single server cache for this data;
      // a Next fetch cache underneath it only adds a second, misaligned TTL.
      const data = await this.getJson<NestListedToken[]>(
        `/listed-tokens?sort=${sort}&limit=${limit}`,
        { noStore: true },
      );
      if (!data) return [];
      const pools = data.map((t) => this.mapListedToken(t));
      // Nest + in-memory logos on the critical path; give DexScreener a short
      // window to fill gaps so the first /api/pools payload already has images.
      this.applyCachedLogos(pools);
      await this.applyLogoFallback(pools, { budgetMs: 250 });
      return pools;
    }

    const limit = options?.limit ?? 100;
    // Token-scoped lookup — avoid scanning /pairs?limit=1000 (misses many pairs
    // and hammers Nest). /tokens/:addr returns the full pairList.
    const tokenKey = (options?.token0 || options?.token1 || "").toLowerCase();
    if (tokenKey && /^0x[a-f0-9]{40}$/.test(tokenKey)) {
      // no-store: pairList must not be served from a stale empty Next fetch cache
      // (e.g. after a Nest restart).
      const token = await this.getJson<NestTokenDetail>(
        `/tokens/${encodeURIComponent(tokenKey)}`,
        { noStore: true },
      );
      if (!token?.pairList?.length) return [];
      let pools = token.pairList.map((p) => this.mapPair(p));
      if (options?.token0 && options?.token1) {
        const t0 = options.token0.toLowerCase();
        const t1 = options.token1.toLowerCase();
        pools = pools.filter((p) => {
          const a = p.token0.toLowerCase();
          const b = p.token1.toLowerCase();
          return (a === t0 && b === t1) || (a === t1 && b === t0);
        });
      }
      const sliced = pools.slice(0, limit);
      this.applyCachedLogos(sliced);
      void this.applyLogoFallback(sliced);
      return sliced;
    }

    const sort = mapOrderToSort(options?.order);
    // Request only what the caller can use (was a fixed limit=1000 sliced to
    // <=200 — Nest serialized 5x the rows any caller ever saw). no-store for the
    // same reason as the rollup path above.
    const data = await this.getJson<NestPair[]>(
      `/pairs?sort=${sort}&limit=${Math.min(limit, 1000)}`,
      { noStore: true },
    );
    if (!data) return [];
    const pools = data.map((p) => this.mapPair(p)).slice(0, limit);
    this.applyCachedLogos(pools);
    void this.applyLogoFallback(pools);
    return pools;
  }

  /** Apply in-memory DexScreener logo cache without awaiting network. */
  private applyCachedLogos(pools: Pool[]): void {
    for (const pool of pools) {
      if (!pool.token0_image && pool.token0_asset_id) {
        const hit = this.logoCache.get(pool.token0_asset_id.toLowerCase());
        if (hit) pool.token0_image = hit;
      }
      if (!pool.token1_image && pool.token1_asset_id) {
        const hit = this.logoCache.get(pool.token1_asset_id.toLowerCase());
        if (hit) pool.token1_image = hit;
      }
    }
  }

  /**
   * Fill missing pool images via DexScreener and patch the in-memory rows.
   * Optional budgetMs: resolve early so listed-tokens stays fast; remaining
   * work continues in the background and warms logoCache for the next request.
   */
  private async applyLogoFallback(
    pools: Pool[],
    opts?: { budgetMs?: number },
  ): Promise<void> {
    const need0 = [
      ...new Set(
        pools
          .filter((p) => !p.token0_image && p.token0_asset_id)
          .map((p) => p.token0_asset_id!.toLowerCase()),
      ),
    ];
    const need1 = [
      ...new Set(
        pools
          .filter((p) => !p.token1_image && p.token1_asset_id)
          .map((p) => p.token1_asset_id!.toLowerCase()),
      ),
    ];
    const need = [...new Set([...need0, ...need1])].filter(
      (a) => !this.logoCache.has(a),
    );
    if (need.length === 0) return;

    const run = async () => {
      const ds = await fetchDexscreenerLogos(
        env.DEXSCREENER_CHAIN_ID ?? "robinhood",
        need,
        12,
      );
      for (const addr of need) {
        // Record misses too (TTL'd inside LogoCache) — without a negative entry
        // every logo-less token re-hit DexScreener on each pools refresh.
        const url = ds.get(addr) ?? null;
        this.logoCache.set(addr, url);
        if (!url) continue;
        for (const pool of pools) {
          if (
            !pool.token0_image &&
            pool.token0_asset_id?.toLowerCase() === addr
          ) {
            pool.token0_image = url;
          }
          if (
            !pool.token1_image &&
            pool.token1_asset_id?.toLowerCase() === addr
          ) {
            pool.token1_image = url;
          }
        }
      }
    };

    const work = run();
    if (opts?.budgetMs != null && opts.budgetMs > 0) {
      // Return early if DexScreener is slow; `work` keeps patching pools + logoCache.
      await Promise.race([
        work,
        new Promise<void>((resolve) => setTimeout(resolve, opts.budgetMs)),
      ]);
      return;
    }

    await work;
  }

  async fetchPoolById(
    poolId: string,
    opts?: { noStore?: boolean },
  ): Promise<Pool | null> {
    const id = poolId.trim().toLowerCase();
    if (!id) return null;

    // live polling (multichart/pair page live=1) must reach Nest every time —
    // without noStore these GETs sit in the 15s Next fetch cache and "live"
    // quotes silently go stale. Same pattern as fetchCandles.
    const noStore = opts?.noStore === true;
    const pair = await this.getJson<NestPair>(`/pairs/${encodeURIComponent(id)}`, { noStore });
    if (pair) return this.mapPair(pair);

    // Might be a token address — fall back to its deepest pair.
    const token = await this.getJson<NestTokenDetail>(`/tokens/${encodeURIComponent(id)}`, {
      noStore,
    });
    if (token?.pairList?.length) return this.mapPair(token.pairList[0]);

    return null;
  }

  async fetchPoolTrades(poolId: string, limit = 50): Promise<Trade[]> {
    const id = poolId.trim().toLowerCase();
    if (!/^0x[a-f0-9]{40}$/.test(id)) return [];
    const data = await this.getJson<NestTrade[]>(
      `/pairs/${encodeURIComponent(id)}/trades?limit=${limit}`,
      { noStore: true },
    );
    return (data ?? []).map((t) => this.mapTrade(t));
  }

  async fetchRecentTrades(limit = 50, sinceHours?: number, minUsd?: number): Promise<Trade[]> {
    const params = new URLSearchParams({ limit: String(limit) });
    if (sinceHours != null && sinceHours > 0) {
      params.set("sinceHours", String(sinceHours));
    }
    if (minUsd != null && minUsd > 0) params.set("minUsd", String(minUsd));
    const data = await this.getJson<NestTrade[]>(`/trades?${params}`, { noStore: true });
    return (data ?? []).map((t) => this.mapTrade(t));
  }

  async fetchCandles(options: FetchCandlesOptions): Promise<Candle[]> {
    const id = options.poolId.trim().toLowerCase();
    if (!id) return [];
    const params = new URLSearchParams({
      interval: options.interval,
      limit: String(options.limit ?? 200),
    });
    if (options.from != null) params.set("from", String(options.from));
    if (options.to != null) params.set("to", String(options.to));
    const data = await this.getJson<{ interval: string; candles: Candle[] }>(
      `/pairs/${encodeURIComponent(id)}/candles?${params}`,
      { noStore: true },
    );
    const candles = data?.candles ?? [];
    return [...candles].sort((a, b) => a.time - b.time);
  }

  async fetchTopTraders(
    pairAddress: string,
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
    const id = pairAddress.trim().toLowerCase();
    if (!id) return [];
    const params = new URLSearchParams({
      limit: String(limit),
      sort,
    });
    return (
      (await this.getJson(`/pairs/${encodeURIComponent(id)}/top-traders?${params}`)) ?? []
    );
  }

  async fetchWalletTrades(
    address: string,
    limit = 200,
    beforeTs?: number,
  ): Promise<import("../types/trade").Trade[]> {
    const a = address.trim().toLowerCase();
    if (!a) return [];
    const params = new URLSearchParams({ limit: String(limit) });
    if (beforeTs != null) params.set("before", String(beforeTs));
    const data = await this.getJson<NestTrade[]>(
      `/wallets/${encodeURIComponent(a)}/trades?${params}`,
    );
    return (data ?? []).map((t) => this.mapTrade(t));
  }

  /* ---------- tokens ---------- */

  private async tokensByAddress(): Promise<Map<string, NestTokenStats>> {
    if (this.tokensCache && Date.now() - this.tokensCache.at < this.tokensCacheTtlMs) {
      return this.tokensCache.byAddr;
    }
    const list = (await this.getJson<NestTokenStats[]>(`/tokens?limit=1000`)) ?? [];
    const byAddr = new Map<string, NestTokenStats>();
    for (const t of list) byAddr.set(t.address.toLowerCase(), t);
    this.tokensCache = { at: Date.now(), byAddr };
    return byAddr;
  }

  private static readonly LITE_BATCH_SIZE = 80;

  /** Batch Nest `/tokens/lite` lookups; fall back to per-id lite GET for misses. */
  private async fetchTokensLiteBatch(ids: string[]): Promise<Map<string, NestTokenStats>> {
    const byAddr = new Map<string, NestTokenStats>();
    if (ids.length === 0) return byAddr;

    const unique = [...new Set(ids.map((id) => id.toLowerCase()))].filter((id) =>
      /^0x[a-f0-9]{40}$/.test(id),
    );

    // no-store: address batches are unique and must not reuse a stale Next fetch
    // cache entry that predates Nest fields (e.g. priceChange24h).
    for (let i = 0; i < unique.length; i += NestIndexer.LITE_BATCH_SIZE) {
      const chunk = unique.slice(i, i + NestIndexer.LITE_BATCH_SIZE);
      const batch = await this.getJson<NestTokenStats[]>(
        `/tokens/lite?addresses=${encodeURIComponent(chunk.join(","))}`,
        { noStore: true },
      );
      if (Array.isArray(batch)) {
        for (const t of batch) {
          if (t?.address) byAddr.set(t.address.toLowerCase(), t);
        }
      }
    }

    const missing = unique.filter((id) => !byAddr.has(id));
    const concurrency = 8;
    for (let i = 0; i < missing.length; i += concurrency) {
      const slice = missing.slice(i, i + concurrency);
      await Promise.all(
        slice.map(async (id) => {
          const t = await this.getJson<NestTokenStats>(
            `/tokens/${encodeURIComponent(id)}?lite=1`,
            { noStore: true },
          );
          if (t) byAddr.set(id, t);
        }),
      );
    }

    return byAddr;
  }

  async fetchTokenMetadata(ids: string[]): Promise<Record<string, TokenInfo>> {
    const out: Record<string, TokenInfo> = {};
    if (ids.length === 0) return out;

    const unique = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
    const valid = unique.filter((id) => /^0x[a-fA-F0-9]{40}$/.test(id));

    const byAddr = await this.fetchTokensLiteBatch(valid);
    for (const id of valid) {
      const hit = byAddr.get(id.toLowerCase());
      if (hit) out[id] = this.mapToken(hit);
    }

    // Ensure every requested address has a stub entry. Shape must stay in sync
    // with isStubTokenInfo above — that is how callers tell stub from real.
    for (const id of unique) {
      if (out[id] || !/^0x[a-fA-F0-9]{40}$/.test(id)) continue;
      out[id] = {
        address: id.toLowerCase(),
        symbol: id.slice(0, 8),
        name: id,
        decimals: 18,
        image: knownTokenLogo(id) ?? null,
        priceUsd: null,
      };
    }

    // In-memory logo cache only on the critical path; DexScreener is async.
    this.applyCachedTokenLogos(out, unique);
    void this.enrichLogos(out, unique);
    return out;
  }

  private applyCachedTokenLogos(out: Record<string, TokenInfo>, ids: string[]): void {
    for (const id of ids) {
      const info = out[id];
      if (!info || info.image) continue;
      const hit = this.logoCache.get(id.toLowerCase());
      if (hit) info.image = hit;
    }
  }

  /** DexScreener fallback for tokens the backend has not stored a logo for yet. */
  private async enrichLogos(out: Record<string, TokenInfo>, ids: string[]): Promise<void> {
    const needLogo = ids.filter((id) => {
      const info = out[id];
      return info && !info.image && /^0x[a-fA-F0-9]{40}$/.test(id);
    });
    if (needLogo.length === 0) return;

    const stillNeed: string[] = [];
    for (const id of needLogo) {
      const key = id.toLowerCase();
      const cached = this.logoCache.get(key);
      if (cached !== undefined) {
        if (cached) out[id]!.image = cached;
        continue;
      }
      stillNeed.push(id);
    }
    if (stillNeed.length === 0) return;

    const dsLogos = await fetchDexscreenerLogos(
      env.DEXSCREENER_CHAIN_ID ?? "robinhood",
      stillNeed,
    );
    for (const id of stillNeed) {
      const img = dsLogos.get(id.toLowerCase()) ?? null;
      this.logoCache.set(id.toLowerCase(), img);
      if (img) out[id]!.image = img;
    }
  }

  async fetchPriceChanges(ids: string[]): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    if (ids.length === 0) return out;

    // No adapter-level cache here on purpose: the only consumer is
    // /api/price-changes, which already caches per-id (30s hit / 10s null) and
    // single-flights its misses — a second TTL layer underneath just made the
    // effective staleness unpredictable.
    const unique = [...new Set(ids.map((id) => id.toLowerCase()))].filter((id) =>
      /^0x[a-f0-9]{40}$/.test(id),
    );
    if (unique.length === 0) return out;

    const byAddr = await this.fetchTokensLiteBatch(unique);
    for (const id of unique) {
      const t = byAddr.get(id);
      const pct =
        t?.priceChange24h != null && Number.isFinite(t.priceChange24h)
          ? t.priceChange24h * 100
          : null;
      if (pct != null) out[id] = pct;
    }

    return out;
  }

  async search(query: string): Promise<{ pools: Pool[]; tokens: TokenInfo[] }> {
    const q = query.trim();
    if (!q) return { pools: [], tokens: [] };
    const data = await this.getJson<{ tokens: NestToken[]; pairs: NestPair[] }>(
      `/search?q=${encodeURIComponent(q)}`,
    );
    if (!data) return { pools: [], tokens: [] };
    return {
      pools: (data.pairs ?? []).map((p) => this.mapPair(p)),
      tokens: (data.tokens ?? []).map((t) => this.mapToken(t)),
    };
  }

  async fetchDefiPools(): Promise<DefiPoolDto[]> {
    // Prefer raw Nest pairs so we keep addresses/decimals/version for LP actions.
    const data = await this.getJson<NestPair[]>(`/pairs?sort=liquidity&limit=50`);
    if (!data?.length) {
      const pools = await this.fetchPools({ limit: 50, order: "liquidity" });
      // Same v4 exclusion as the preferred path below — the string-shaped
      // fallback would otherwise bucket v4 as "v2" and offer LP actions
      // against a synthetic address.
      return pools.filter((p) => String(p.pool_version).toLowerCase() !== "v4").map((p) => {
        const tvl = Number(p.tvl_usd) || 0;
        const volume24h = Number(p.volume_24h_usd) || 0;
        const fee = p.fee ?? null;
        const version =
          (p as { _version?: "v2" | "v3" })._version ??
          (String(p.pool_version).toUpperCase() === "V3" ? "v3" : "v2");
        return {
          poolName: `${p.token0}/${p.token1}`,
          poolHash: p.pool_hash ?? p.pool_name,
          token0: p.token0,
          token1: p.token1,
          token0Address: p.token0_asset_id ?? "",
          token1Address: p.token1_asset_id ?? "",
          token0Decimals: Number((p as { _base_decimals?: number })._base_decimals) || 18,
          token1Decimals: Number((p as { _quote_decimals?: number })._quote_decimals) || 18,
          token0Image: p.token0_image ?? null,
          token1Image: p.token1_image ?? null,
          fee,
          version,
          factory: String((p as { factory?: string }).factory ?? ""),
          tvl,
          volume24h,
          volume30d: 0,
          apr: Number(p.apr_24h) || estimateFeeApr(volume24h, tvl, fee),
          reserve0: Number(p.token0_amount) || 0,
          reserve1: Number(p.token1_amount) || 0,
        };
      });
    }

    return data.filter((p) => !isV4Pair(p)).map((p) => {
      const version = pairVersion(p);
      const fee = p.feeTier ?? null;
      const tvl = Number(p.liquidityUsd) || 0;
      const volume24h = Number(p.volume24hUsd) || 0;
      return {
        poolName: `${p.base.symbol || "TOKEN"}/${p.quote.symbol || "TOKEN"}`,
        poolHash: p.address,
        token0: p.base.symbol || "TOKEN",
        token1: p.quote.symbol || "TOKEN",
        token0Address: p.base.address,
        token1Address: p.quote.address,
        token0Decimals: p.base.decimals ?? 18,
        token1Decimals: p.quote.decimals ?? 18,
        token0Image: this.logoUrl(p.base),
        token1Image: this.logoUrl(p.quote),
        fee,
        version,
        factory: p.factory,
        tvl,
        volume24h,
        volume30d: 0,
        apr: estimateFeeApr(volume24h, tvl, fee),
        reserve0: Number(p.reserveBase) || 0,
        reserve1: Number(p.reserveQuote) || 0,
      };
    });
  }

  /* ---------- launches (backend-owned; on-chain NOXA reader as fallback) ---------- */

  private mapLaunch(l: NestLaunch): Launch {
    const createdAt = l.ts ? new Date(l.ts * 1000).toISOString() : null;
    return {
      vault_address: l.pool,
      sale_owner: l.deployer,
      sale_status: l.status === "finished" ? "finished" : "ongoing",
      selling_token_collection: l.token,
      selling_token_category: "Token",
      selling_token_type: l.symbol,
      selling_token_instance: l.name,
      selling_token_additional_key: "none",
      native_token_collection: "WETH",
      native_token_type: "WETH",
      native_token_quantity: l.nativeInPool,
      last_block_number: l.block,
      last_tx_number: l.txHash,
      created_at: createdAt,
      updated_at: createdAt,
      // passthrough enrichments consumed by the launches UI
      token_address: l.token,
      pool_address: l.pool,
      pair_token: l.pairToken,
      // The token's own logo first (pad tokens bake it on-chain; the backend
      // serves it once LaunchLogoJob has asked) — the static map is the
      // last-resort fallback it always was.
      image_url: l.logoUrl ?? knownTokenLogo(l.token, l.symbol),
      price_usd: l.priceUsd,
      market_cap_usd: l.marketCapUsd ?? null,
      volume_24h_usd: l.volume24hUsd,
      liquidity_usd: l.liquidityUsd,
      graduation_target: l.graduationTarget,
      graduation_progress: l.graduationProgress,
      launchpad_url: l.launchpadUrl,
      // The backend already attributes the pad (registry: noxa/pons/party/…).
      // This adapter once hardcoded "noxa" here, which mislabeled every other
      // pad's launches on the web — pass the real attribution through.
      source: l.source || "unknown",
      launchpad_name: l.launchpadName ?? null,
      launch_source: l.source || "unknown",
      pair_href: `/pair/${l.pool}`,
      deployer_history: l.deployerHistory ?? null,
      index_latency_sec: l.indexLatencySec ?? null,
    } as Launch;
  }

  async fetchLaunches(): Promise<Launch[]> {
    const data = await this.getJson<NestLaunch[]>(`/launches?limit=60`);
    // Until the backend's one-time launch backfill completes it may return an
    // empty list — fall back to the on-chain NOXA reader so the feed is never blank.
    if (!data || data.length === 0) return this.fallback.fetchLaunches();
    return data.map((l) => this.mapLaunch(l));
  }

  async fetchLaunchpadStatus(): Promise<Record<string, string>> {
    const data = await this.getJson<Record<string, string>>(`/launchpad-status`);
    return data ?? this.fallback.fetchLaunchpadStatus();
  }

  fetchBridgeTransactions(sinceHours?: number, limit?: number): Promise<BridgeTx[]> {
    return this.fallback.fetchBridgeTransactions(sinceHours, limit);
  }

  fetchWalletTransactions(address: string, page?: number, size?: number): Promise<WalletTx[]> {
    return this.fallback.fetchWalletTransactions(address, page, size);
  }

  fetchTokenHoldings(address: string): Promise<string[]> {
    return this.fallback.fetchTokenHoldings(address);
  }

  /**
   * Refuses rather than answering, because it cannot: the Nest backend has no
   * premium concept and the fallback adapter's implementation is a stub that
   * returns `{ isPremium: false }` for everyone.
   *
   * PremiumService only reaches this when PREMIUM_TOKEN_ADDRESS, PREMIUM_RECIPIENT
   * and a positive PREMIUM_AMOUNT are all configured — i.e. only when an operator
   * believes gating is live. Delegating to the stub there would deny every paying
   * wallet while looking like a real answer, and nothing would ever surface it. A
   * thrown error reaches the operator's logs; the client already fails closed, so
   * no one is wrongly let in either way.
   *
   * Wiring this for real means answering "did `address` send `requiredAmount` of
   * `tokenAddress` to `recipient` within `windowDays`". The backend indexes the
   * transfers that would answer it (GET /explorer/tokens/:address/transfers), but
   * there is no endpoint for the question itself yet.
   */
  checkPremiumTransfers(
    _params: PremiumTransferCheck,
  ): Promise<{ isPremium: boolean; totalSent: number }> {
    return Promise.reject(
      new Error(
        "Premium gating is configured but this indexer cannot evaluate it. " +
          "Implement a premium-transfer check on the Nest backend, or run with " +
          "INDEXER_PROVIDER=http against a backend that serves /premium-check.",
      ),
    );
  }
}

function mapOrderToSort(order?: string): "volume" | "liquidity" | "mcap" | "recent" {
  const o = (order ?? "").toLowerCase();
  if (o.includes("liq") || o.includes("tvl")) return "liquidity";
  if (o.includes("mcap") || o.includes("cap")) return "mcap";
  if (o.includes("recent") || o.includes("new") || o.includes("created")) return "recent";
  return "volume";
}
