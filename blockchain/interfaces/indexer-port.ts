import type { Pool } from "../types/pool";
import type { Trade } from "../types/trade";
import type { Candle } from "../types/candle";
import type { Launch } from "../types/launch";
import type { TokenInfo } from "../types/token";

export interface FetchPoolsOptions {
  limit?: number;
  order?: string;
  token0?: string;
  token1?: string;
  /** When true, return one row per token (aggregated across all WETH pools). */
  rollup?: boolean;
}

export interface FetchCandlesOptions {
  poolId: string;
  interval: "1m" | "5m" | "15m" | "1h" | "4h" | "1d";
  limit?: number;
  /** Inclusive unix-seconds lower bound (paginated history). */
  from?: number;
  /** Inclusive unix-seconds upper bound (paginated history). */
  to?: number;
}

export interface WalletTx {
  hash: string;
  blockNumber?: number;
  createdAt: string;
  from?: string;
  to?: string;
  type?: string;
  assetId?: string;
  quantity?: number;
  usdVolume?: number | null;
  raw?: Record<string, unknown>;
}

/** Canonical Orbit bridge transfer (Ethereum ↔ Robinhood Chain). */
export type BridgeGateway = "inbox" | "erc20" | "custom" | "weth" | "arbsys";

export interface BridgeTx {
  /** `${txHash}:${logIndex}` */
  id: string;
  txHash: string;
  createdAt: string;
  /** into Robinhood Chain / out of Robinhood Chain */
  direction: "in" | "out";
  assetSymbol: string;
  /** L1 token address for ERC-20s; zero address for native ETH */
  assetAddress: string;
  l2TokenAddress?: string;
  amount: number;
  amountRaw: string;
  decimals: number;
  usdVolume: number | null;
  from: string;
  to: string;
  gateway: BridgeGateway;
  observedOn: "l1" | "l2";
  blockNumber: number;
  logIndex: number;
}

export interface DefiPoolDto {
  poolName: string;
  poolHash: string;
  token0: string;
  token1: string;
  token0Address: string;
  token1Address: string;
  token0Decimals: number;
  token1Decimals: number;
  token0Image: string | null;
  token1Image: string | null;
  /**
   * Uniswap fee units (500 = 0.05%, 3000 = 0.30%, 10000 = 1%). V2 pools are always
   * 3000. Null when the indexer has no tier for the pool yet — do NOT substitute a
   * default, because for v3 this is also the pool selector for a mint.
   */
  fee: number | null;
  version: "v2" | "v3";
  factory: string;
  tvl: number;
  volume24h: number;
  volume30d: number;
  /** Estimated fee APR from 24h volume × fee rate × 365 / TVL (not incentive farming). */
  apr: number;
  reserve0: number;
  reserve1: number;
}

export interface PremiumTransferCheck {
  address: string;
  tokenAddress?: string;
  recipient?: string;
  requiredAmount: number;
  windowDays: number;
}

/**
 * Port for indexed/analytics data that cannot be read cheaply from raw RPC.
 * TODO: Replace PlaceholderIndexer with a Robinhood Chain indexer implementation.
 */
export interface IndexerPort {
  fetchPools(options?: FetchPoolsOptions): Promise<Pool[]>;
  /**
   * `noStore` bypasses any adapter-level HTTP caching (Next fetch cache) —
   * live pollers need every call to reach the upstream. Adapters without such
   * caching may ignore it.
   */
  fetchPoolById(poolId: string, opts?: { noStore?: boolean }): Promise<Pool | null>;
  fetchPoolTrades(poolId: string, limit?: number): Promise<Trade[]>;
  /**
   * `minUsd` is a dust floor applied server-side, so `limit` still returns
   * `limit` rows above it rather than however many survive a client filter.
   */
  fetchRecentTrades(limit?: number, sinceHours?: number, minUsd?: number): Promise<Trade[]>;
  fetchCandles(options: FetchCandlesOptions): Promise<Candle[]>;
  fetchLaunches(): Promise<Launch[]>;
  fetchLaunchpadStatus(): Promise<Record<string, string>>;
  fetchBridgeTransactions(sinceHours?: number, limit?: number): Promise<BridgeTx[]>;
  fetchDefiPools(): Promise<DefiPoolDto[]>;
  fetchTokenMetadata(ids: string[]): Promise<Record<string, TokenInfo>>;
  search(query: string): Promise<{ pools: Pool[]; tokens: TokenInfo[] }>;
  fetchWalletTransactions(address: string, page?: number, size?: number): Promise<WalletTx[]>;
  fetchTokenHoldings(address: string): Promise<string[]>;
  checkPremiumTransfers(params: PremiumTransferCheck): Promise<{
    isPremium: boolean;
    totalSent: number;
  }>;
  fetchPriceChanges(ids: string[]): Promise<Record<string, number>>;
}
