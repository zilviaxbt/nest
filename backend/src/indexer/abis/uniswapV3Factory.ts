/**
 * Uniswap V3 (and compatible forks) Factory ABI — event fragments only.
 *
 * `PoolCreated` announces every new V3 pool (with its fee tier). Distinct from
 * V2's `PairCreated`, so both can be tracked side by side.
 */
export const UNISWAP_V3_FACTORY_ABI: readonly string[] = [
  "event PoolCreated(address indexed token0, address indexed token1, uint24 indexed fee, int24 tickSpacing, address pool)",
];
