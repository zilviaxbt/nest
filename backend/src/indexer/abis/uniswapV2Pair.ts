/**
 * Uniswap V2 (and compatible forks) Pair ABI — event fragments only.
 * These are the core DEX events used for pricing, liquidity and volume later.
 */
export const UNISWAP_V2_PAIR_ABI: readonly string[] = [
  "event Swap(address indexed sender, uint256 amount0In, uint256 amount1In, uint256 amount0Out, uint256 amount1Out, address indexed to)",
  "event Mint(address indexed sender, uint256 amount0, uint256 amount1)",
  "event Burn(address indexed sender, uint256 amount0, uint256 amount1, address indexed to)",
  "event Sync(uint112 reserve0, uint112 reserve1)",
];
