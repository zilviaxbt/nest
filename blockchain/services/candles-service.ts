import type { IndexerPort, FetchCandlesOptions } from "../interfaces/indexer-port";
import type { Candle } from "../types/candle";

export class CandlesService {
  constructor(private readonly indexer: IndexerPort) {}

  fetchCandles(options: FetchCandlesOptions): Promise<Candle[]> {
    return this.indexer.fetchCandles(options);
  }
}
