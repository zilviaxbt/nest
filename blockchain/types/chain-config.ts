export type ChainKey = "robinhood" | "ethereum" | "base";

export interface NativeCurrency {
  name: string;
  symbol: string;
  decimals: number;
}

export interface ChainConfig {
  key: ChainKey;
  name: string;
  chainId: number;
  rpcUrl?: string;
  nativeCurrency: NativeCurrency;
  explorerUrl?: string;
  explorerApiUrl?: string;
  explorerApiKey?: string;
  indexerUrl?: string;
  priceApiUrl?: string;
  dexFactoryAddress?: string;
  dexRouterAddress?: string;
  wrappedNativeAddress?: string;
  multicallAddress?: string;
  dexUrl?: string;
  /** Symbols treated as quote assets for pair display reversal */
  quoteSymbols: string[];
}
