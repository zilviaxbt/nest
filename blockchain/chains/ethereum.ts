import { env } from "@/lib/env";
import type { ChainConfig } from "../types/chain-config";

/**
 * Example Ethereum mainnet profile — demonstrates multi-chain registration.
 * Uses the same env vars; switch ACTIVE_CHAIN=ethereum and set CHAIN_ID/RPC_URL.
 */
export function getEthereumChainConfig(): ChainConfig {
  const nativeSymbol = env.NATIVE_CURRENCY_SYMBOL || "ETH";
  return {
    key: "ethereum",
    name: "Ethereum",
    chainId: env.CHAIN_ID || 1,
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
