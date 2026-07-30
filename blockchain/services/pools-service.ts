import type { IndexerPort, FetchPoolsOptions } from "../interfaces/indexer-port";
import type { Pool } from "../types/pool";

export class PoolsService {
  constructor(private readonly indexer: IndexerPort) {}

  fetchPools(options?: FetchPoolsOptions): Promise<Pool[]> {
    return this.indexer.fetchPools(options);
  }

  fetchPoolById(poolId: string): Promise<Pool | null> {
    return this.indexer.fetchPoolById(poolId);
  }
}
