export interface TokenInfo {
  address: string;
  symbol: string;
  name: string;
  decimals: number;
  totalSupply?: string;
  image?: string | null;
  priceUsd?: number | null;
  marketCapUsd?: number | null;
}

export interface TokenBalance {
  token: TokenInfo;
  balance: string;
  balanceFormatted: number;
}
