import type { ChainConfig } from "../types/chain-config";
import { EvmProvider } from "./evm-provider";

/** Base L2 provider — config-only subclass of EvmProvider. */
export class BaseProvider extends EvmProvider {
  constructor(config: ChainConfig) {
    super(config);
  }
}
