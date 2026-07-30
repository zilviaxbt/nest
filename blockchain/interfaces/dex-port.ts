/**
 * DEX discovery / on-chain factory helpers.
 * TODO: Implement Uniswap-v2/v3 style factory reads for Robinhood DEX.
 */
export interface DexPort {
  getFactoryAddress(): string | undefined;
  getRouterAddress(): string | undefined;
  getWrappedNativeAddress(): string | undefined;
}
