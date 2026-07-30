/**
 * Uniswap V3 (and compatible forks) Pool ABI — event fragments only.
 *
 * V3 differs fundamentally from V2: there is no `Sync`/reserves. The spot price
 * lives in `slot0.sqrtPriceX96`, which the `Swap` event also carries, and pool
 * TVL is the raw token balances held by the pool contract. Amounts on `Swap` are
 * signed (int256): positive = token into the pool, negative = token out.
 *
 * Event signatures differ from V2, so their topic0 hashes never collide — the
 * registry decodes each correctly, and `DecodedEvent.abi` distinguishes them.
 */
export const UNISWAP_V3_POOL_ABI: readonly string[] = [
  "event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)",
  "event Mint(address sender, address indexed owner, int24 indexed tickLower, int24 indexed tickUpper, uint128 amount, uint256 amount0, uint256 amount1)",
  "event Burn(address indexed owner, int24 indexed tickLower, int24 indexed tickUpper, uint128 amount, uint256 amount0, uint256 amount1)",
];
