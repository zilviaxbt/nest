import type { IBlockchainProvider, ILogger } from "../interfaces";
import type { AppConfig } from "../types";
import { ReconnectingWebSocketProvider } from "./ReconnectingWebSocketProvider";

/**
 * Creates the blockchain provider from configuration.
 *
 * This factory is the single decision point for "how do we talk to the chain".
 * Today it always returns a reconnecting WebSocket provider; tomorrow it can
 * branch on config to return an HTTP-polling provider, a multi-endpoint failover
 * provider, or a historical-replay provider — all without changing callers.
 */
export class ProviderFactory {
  constructor(
    private readonly config: AppConfig,
    private readonly logger: ILogger,
  ) {}

  public create(): IBlockchainProvider {
    return new ReconnectingWebSocketProvider(
      this.config.rpcUrl,
      this.config.reconnect,
      this.logger,
    );
  }
}
