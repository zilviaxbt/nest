import type { IndexerPort, BridgeTx, DefiPoolDto } from "../interfaces/indexer-port";
import type { DexPort } from "../interfaces/dex-port";
import type { OrbitBridgeIndexer } from "../adapters/orbit-bridge-indexer";

export class BridgeService {
  constructor(private readonly orbit: OrbitBridgeIndexer) {}

  fetchBridgeTransactions(
    sinceHours = 24,
    limit = 100,
    direction?: "in" | "out"
  ): Promise<BridgeTx[]> {
    return this.orbit.fetchBridgeTransactions(sinceHours, limit, direction);
  }
}

export class DefiService {
  constructor(
    private readonly indexer: IndexerPort,
    private readonly dex: DexPort
  ) {}

  fetchDefiPools(): Promise<DefiPoolDto[]> {
    return this.indexer.fetchDefiPools();
  }

  getDexAddresses() {
    return {
      factory: this.dex.getFactoryAddress(),
      router: this.dex.getRouterAddress(),
      wrappedNative: this.dex.getWrappedNativeAddress(),
    };
  }
}
