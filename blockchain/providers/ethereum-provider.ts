import type { ChainConfig } from "../types/chain-config";
import { EvmProvider } from "./evm-provider";

/** Ethereum mainnet provider — config-only subclass of EvmProvider. */
export class EthereumProvider extends EvmProvider {
  constructor(config: ChainConfig) {
    super(config);
  }
}
