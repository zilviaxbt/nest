import { env } from "@/lib/env";
import type { ChainKey } from "../types/chain-config";
import type { BlockchainProvider } from "../interfaces/blockchain-provider";
import {
  getRobinhoodChainConfig,
  getEthereumChainConfig,
  getBaseChainConfig,
} from "../chains";
import { RobinhoodProvider } from "./robinhood-provider";
import { EthereumProvider } from "./ethereum-provider";
import { BaseProvider } from "./base-provider";

const registry = new Map<ChainKey, BlockchainProvider>();

function createProvider(key: ChainKey): BlockchainProvider {
  switch (key) {
    case "robinhood":
      return new RobinhoodProvider(getRobinhoodChainConfig());
    case "ethereum":
      return new EthereumProvider(getEthereumChainConfig());
    case "base":
      return new BaseProvider(getBaseChainConfig());
    default: {
      const _exhaustive: never = key;
      throw new Error(`Unsupported chain: ${_exhaustive}`);
    }
  }
}

/**
 * Resolve a BlockchainProvider by chain key.
 * Adding a chain: (1) chain config file (2) provider subclass (3) register here.
 */
export function getProvider(chainKey?: ChainKey): BlockchainProvider {
  const key = chainKey ?? env.ACTIVE_CHAIN;
  let provider = registry.get(key);
  if (!provider) {
    provider = createProvider(key);
    registry.set(key, provider);
  }
  return provider;
}

export function resetProviderCache(): void {
  registry.clear();
}
