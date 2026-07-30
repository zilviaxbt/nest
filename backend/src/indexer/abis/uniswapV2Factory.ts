/**
 * Uniswap V2 (and compatible forks) Factory ABI — event fragments only.
 *
 * Human-readable ABI format (ethers parses these directly). We only include the
 * events the indexer decodes; add more fragments here as needed.
 */
export const UNISWAP_V2_FACTORY_ABI: readonly string[] = [
  "event PairCreated(address indexed token0, address indexed token1, address pair, uint256 pairIndex)",
];
