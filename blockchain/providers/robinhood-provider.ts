import type { ChainConfig } from "../types/chain-config";
import { EvmProvider } from "./evm-provider";

/**
 * Robinhood Chain provider — configuration only; all EVM logic lives in EvmProvider.
 */
export class RobinhoodProvider extends EvmProvider {
  constructor(config: ChainConfig) {
    super(config);
  }
}
