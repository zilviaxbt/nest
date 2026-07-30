import type { IndexerPort } from "../interfaces/indexer-port";
import type { Pool } from "../types/pool";
import type { TokenInfo } from "../types/token";

export class SearchService {
  constructor(private readonly indexer: IndexerPort) {}

  search(query: string): Promise<{ pools: Pool[]; tokens: TokenInfo[] }> {
    return this.indexer.search(query);
  }
}
