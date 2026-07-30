/**
 * External price feed port.
 * TODO: Connect to Robinhood Chain price API / oracle when available.
 */
export interface PricePort {
  getTokenPriceUsd(addressOrSymbol: string): Promise<number | null>;
  getTokenPricesUsd(ids: string[]): Promise<Record<string, number | null>>;
}
