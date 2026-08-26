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

const warned = new Set<string>();

function todoOnce(method: string): void {
  if (warned.has(method)) return;
  warned.add(method);
  console.warn(
    `[PlaceholderIndexer] TODO: ${method} — wire INDEXER_URL / Robinhood indexer. Returning empty data.`
  );
}

/**
 * Placeholder indexer used until Robinhood Chain exposes analytics APIs.
 * Returns empty results so the UI can render without coupling to a vendor.
 */
export class PlaceholderIndexer implements IndexerPort {
  async fetchPools(_options?: FetchPoolsOptions): Promise<Pool[]> {
    todoOnce("fetchPools");
    return [];
  }

  async fetchPoolById(_poolId: string): Promise<Pool | null> {
    todoOnce("fetchPoolById");
    return null;
  }

  async fetchPoolTrades(_poolId: string, _limit?: number): Promise<Trade[]> {
    todoOnce("fetchPoolTrades");
    return [];
  }

  async fetchRecentTrades(_limit?: number, _sinceHours?: number, _minUsd?: number): Promise<Trade[]> {
    todoOnce("fetchRecentTrades");
    return [];
  }

  async fetchCandles(_options: FetchCandlesOptions): Promise<Candle[]> {
    todoOnce("fetchCandles");
    return [];
  }

  async fetchLaunches(): Promise<Launch[]> {
    todoOnce("fetchLaunches");
    return [];
  }

  async fetchLaunchpadStatus(): Promise<Record<string, string>> {
    todoOnce("fetchLaunchpadStatus");
    return {};
  }

  async fetchBridgeTransactions(_sinceHours?: number, _limit?: number): Promise<BridgeTx[]> {
    todoOnce("fetchBridgeTransactions");
    return [];
  }

  async fetchDefiPools(): Promise<DefiPoolDto[]> {
    todoOnce("fetchDefiPools");
    return [];
  }

  async fetchTokenMetadata(_ids: string[]): Promise<Record<string, TokenInfo>> {
    todoOnce("fetchTokenMetadata");
    return {};
  }

  async search(_query: string): Promise<{ pools: Pool[]; tokens: TokenInfo[] }> {
    todoOnce("search");
    return { pools: [], tokens: [] };
  }

  async fetchWalletTransactions(
    _address: string,
    _page?: number,
    _size?: number
  ): Promise<WalletTx[]> {
    todoOnce("fetchWalletTransactions");
    return [];
  }

  async fetchTokenHoldings(_address: string): Promise<string[]> {
    todoOnce("fetchTokenHoldings");
    return [];
  }

  async checkPremiumTransfers(_params: PremiumTransferCheck): Promise<{
    isPremium: boolean;
    totalSent: number;
  }> {
    todoOnce("checkPremiumTransfers");
    return { isPremium: false, totalSent: 0 };
  }

  async fetchPriceChanges(_ids: string[]): Promise<Record<string, number>> {
    todoOnce("fetchPriceChanges");
    return {};
  }
}
