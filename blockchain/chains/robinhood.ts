import { env } from "@/lib/env";
import type { ChainConfig } from "../types/chain-config";

/**
 * Robinhood Chain configuration assembled from environment variables.
 * No RPC URLs, chain IDs, or contract addresses are hardcoded.
 */
export function getRobinhoodChainConfig(): ChainConfig {
  const nativeSymbol = env.NATIVE_CURRENCY_SYMBOL;
  return {
    key: "robinhood",
    name: "Robinhood Chain",
    chainId: env.CHAIN_ID,
    rpcUrl: env.RPC_URL,
    nativeCurrency: {
      name: env.NATIVE_CURRENCY_NAME,
      symbol: nativeSymbol,
      decimals: env.NATIVE_CURRENCY_DECIMALS,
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
    quoteSymbols: [nativeSymbol.toUpperCase(), "WETH", "USDC", "USDT", "DAI"].filter(
      (v, i, a) => a.indexOf(v) === i
    ),
  };
}
