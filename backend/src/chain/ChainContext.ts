import type { IBlockchainProvider, ILogger } from "../interfaces";
import type { ChainNetwork } from "../types";
import { withTimeout } from "../utils";

/**
 * Holds the live connection to a single chain and the resolved network identity.
 *
 * Bundling the provider with its network metadata gives downstream components a
 * single injectable "chain" object. When Nest becomes multi-chain, we simply
 * construct one ChainContext per chain — no global singletons involved.
 */
export class ChainContext {
  private network: ChainNetwork | undefined;
  private readonly logger: ILogger;
  private readonly networkResolveTimeoutMs = 5000;

  constructor(
    public readonly provider: IBlockchainProvider,
    logger: ILogger,
  ) {
    this.logger = logger.child("chain");
  }

  /** Connect and resolve the network identity. */
  public async init(): Promise<void> {
    await this.provider.connect();

    // Resolve the network without blocking startup: if the chain is unreachable,
    // ethers queues getNetwork() indefinitely, so we bound it. Either way the
    // rest of the app (HTTP server, indexers) must start, and the network is
    // re-resolved lazily via refreshNetwork() once a connection is established.
    await this.refreshNetwork(this.networkResolveTimeoutMs);
    if (!this.network) {
      this.logger.warn("Network identity not yet available; continuing startup");
    }
  }

  /**
   * Attempt to (re)resolve the network identity, bounded by a timeout. Safe to
   * call repeatedly (e.g. after a reconnect or on demand from the API layer).
   */
  public async refreshNetwork(timeoutMs = this.networkResolveTimeoutMs): Promise<ChainNetwork | undefined> {
    try {
      const network = await withTimeout(this.provider.getNetwork(), timeoutMs);
      this.network = network;
      this.logger.info("Chain ready", { chainId: network.chainId, name: network.name });
    } catch (err) {
      this.logger.debug("Network resolve attempt failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return this.network;
  }

  public getNetwork(): ChainNetwork | undefined {
    return this.network;
  }

  public async shutdown(): Promise<void> {
    await this.provider.disconnect();
  }
}
