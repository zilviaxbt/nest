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
import { PlaceholderIndexer } from "./placeholder-indexer";

/**
 * HTTP indexer client.
 * Expects a REST API under INDEXER_URL with normalized Nest DTO shapes.
 * Falls back to PlaceholderIndexer on failure.
 *
 * Suggested contract (TODO — document when Robinhood indexer ships):
 *   GET /pools
 *   GET /pools/:id
 *   GET /pools/:id/trades
 *   GET /trades
 *   GET /candles?pool=&interval=&limit=
 *   GET /launches
 *   GET /search?q=
 *   GET /wallet/:address/txs
 *   GET /wallet/:address/tokens
 *   GET /premium-check
 *   GET /price-changes?ids=
 */
export class HttpIndexer implements IndexerPort {
  private readonly fallback = new PlaceholderIndexer();

  constructor(private readonly baseUrl: string) {}

  private async getJson<T>(path: string): Promise<T | null> {
    try {
      const res = await fetch(`${this.baseUrl.replace(/\/$/, "")}${path}`, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) return null;
      return (await res.json()) as T;
    } catch (e) {
      console.warn(`[HttpIndexer] ${path} failed:`, e);
      return null;
    }
  }

  async fetchPools(options?: FetchPoolsOptions): Promise<Pool[]> {
    const params = new URLSearchParams();
    if (options?.limit) params.set("limit", String(options.limit));
    if (options?.order) params.set("order", options.order);
    if (options?.token0) params.set("token0", options.token0);
    if (options?.token1) params.set("token1", options.token1);
    const qs = params.toString();
    const data = await this.getJson<Pool[]>(`/pools${qs ? `?${qs}` : ""}`);
    return data ?? this.fallback.fetchPools(options);
  }

  async fetchPoolById(poolId: string): Promise<Pool | null> {
    const data = await this.getJson<Pool>(`/pools/${encodeURIComponent(poolId)}`);
    return data ?? this.fallback.fetchPoolById(poolId);
  }

  async fetchPoolTrades(poolId: string, limit = 50): Promise<Trade[]> {
    const data = await this.getJson<Trade[]>(
      `/pools/${encodeURIComponent(poolId)}/trades?limit=${limit}`
    );
    return data ?? this.fallback.fetchPoolTrades(poolId, limit);
  }

  async fetchRecentTrades(limit = 50, sinceHours?: number, minUsd?: number): Promise<Trade[]> {
    const params = new URLSearchParams({ limit: String(limit) });
    if (sinceHours != null && sinceHours > 0) {
      params.set("sinceHours", String(sinceHours));
    }
    if (minUsd != null && minUsd > 0) params.set("minUsd", String(minUsd));
    const data = await this.getJson<Trade[]>(`/trades?${params}`);
    return data ?? this.fallback.fetchRecentTrades(limit, sinceHours, minUsd);
  }

  async fetchCandles(options: FetchCandlesOptions): Promise<Candle[]> {
    const params = new URLSearchParams({
      pool: options.poolId,
      interval: options.interval,
      limit: String(options.limit ?? 200),
    });
    const data = await this.getJson<Candle[]>(`/candles?${params}`);
    return data ?? this.fallback.fetchCandles(options);
  }

  async fetchLaunches(): Promise<Launch[]> {
    const data = await this.getJson<Launch[]>("/launches");
    return data ?? this.fallback.fetchLaunches();
  }

  async fetchLaunchpadStatus(): Promise<Record<string, string>> {
    const data = await this.getJson<Record<string, string>>("/launchpad-status");
    return data ?? this.fallback.fetchLaunchpadStatus();
  }

  async fetchBridgeTransactions(sinceHours = 24, limit = 100): Promise<BridgeTx[]> {
    const data = await this.getJson<BridgeTx[]>(
      `/bridge-transactions?sinceHours=${sinceHours}&limit=${limit}`
    );
    return data ?? this.fallback.fetchBridgeTransactions(sinceHours, limit);
  }

  async fetchDefiPools(): Promise<DefiPoolDto[]> {
    const data = await this.getJson<DefiPoolDto[]>("/defi-pools");
    return data ?? this.fallback.fetchDefiPools();
  }

  async fetchTokenMetadata(ids: string[]): Promise<Record<string, TokenInfo>> {
    if (ids.length === 0) return {};
    const data = await this.getJson<Record<string, TokenInfo>>(
      `/tokens?ids=${ids.map(encodeURIComponent).join(",")}`
    );
    return data ?? this.fallback.fetchTokenMetadata(ids);
  }

  async search(query: string): Promise<{ pools: Pool[]; tokens: TokenInfo[] }> {
    const data = await this.getJson<{ pools: Pool[]; tokens: TokenInfo[] }>(
      `/search?q=${encodeURIComponent(query)}`
    );
    return data ?? this.fallback.search(query);
  }

  async fetchWalletTransactions(
    address: string,
    page = 0,
    size = 50
  ): Promise<WalletTx[]> {
    const data = await this.getJson<WalletTx[]>(
      `/wallet/${encodeURIComponent(address)}/txs?page=${page}&size=${size}`
    );
    return data ?? this.fallback.fetchWalletTransactions(address, page, size);
  }

  async fetchTokenHoldings(address: string): Promise<string[]> {
    const data = await this.getJson<string[]>(
      `/wallet/${encodeURIComponent(address)}/tokens`
    );
    return data ?? this.fallback.fetchTokenHoldings(address);
  }

  async checkPremiumTransfers(params: PremiumTransferCheck): Promise<{
    isPremium: boolean;
    totalSent: number;
  }> {
    const q = new URLSearchParams({
      address: params.address,
      requiredAmount: String(params.requiredAmount),
      windowDays: String(params.windowDays),
    });
    if (params.tokenAddress) q.set("tokenAddress", params.tokenAddress);
    if (params.recipient) q.set("recipient", params.recipient);
    const data = await this.getJson<{ isPremium: boolean; totalSent: number }>(
      `/premium-check?${q}`
    );
    return data ?? this.fallback.checkPremiumTransfers(params);
  }

  async fetchPriceChanges(ids: string[]): Promise<Record<string, number>> {
    if (ids.length === 0) return {};
    const data = await this.getJson<Record<string, number>>(
      `/price-changes?ids=${ids.map(encodeURIComponent).join(",")}`
    );
    return data ?? this.fallback.fetchPriceChanges(ids);
  }
}
