import { env } from "@/lib/env";
import type { ChainConfig } from "../types/chain-config";

/**
 * Example Base L2 profile — demonstrates multi-chain registration.
 * Switch ACTIVE_CHAIN=base and set CHAIN_ID/RPC_URL accordingly.
 */
export function getBaseChainConfig(): ChainConfig {
  const nativeSymbol = env.NATIVE_CURRENCY_SYMBOL || "ETH";
  return {
    key: "base",
    name: "Base",
    chainId: env.CHAIN_ID || 8453,
    rpcUrl: env.RPC_URL,
    nativeCurrency: {
      name: env.NATIVE_CURRENCY_NAME || "Ether",
      symbol: nativeSymbol,
      decimals: env.NATIVE_CURRENCY_DECIMALS || 18,
    },
    explorerUrl: env.EXPLORER_URL ?? env.NEXT_PUBLIC_EXPLORER_URL,
    explorerApiUrl: env.EXPLORER_API_URL,
    explorerApiKey: env.EXPLORER_API_KEY,
    indexerUrl: env.INDEXER_URL,
    priceApiUrl: env.PRICE_API_URL,
    dexFactoryAddress: env.DEX_FACTORY_ADDRESS,
    dexRouterAddress: env.DEX_ROUTER_ADDRESS,
    wrappedNativeAddress: env.WRAPPED_NATIVE_ADDRESS,
    multicallAddress: env.MULTICALL_ADDRESS,
    dexUrl: env.DEX_URL ?? env.NEXT_PUBLIC_DEX_URL,
    quoteSymbols: ["ETH", "WETH", "USDC", "USDT", "DAI"],
  };
}
