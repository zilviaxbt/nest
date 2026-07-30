import type { IndexerPort } from "../interfaces/indexer-port";
import type { Trade } from "../types/trade";

export class TradesService {
  constructor(private readonly indexer: IndexerPort) {}

  fetchPoolTrades(poolId: string, limit?: number): Promise<Trade[]> {
    return this.indexer.fetchPoolTrades(poolId, limit);
  }

  fetchRecentTrades(limit?: number, sinceHours?: number): Promise<Trade[]> {
    return this.indexer.fetchRecentTrades(limit, sinceHours);
  }
}
