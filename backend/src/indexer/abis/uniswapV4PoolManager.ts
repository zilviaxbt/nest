/**
 * Uniswap V4 (and compatible forks, e.g. pools.trade) PoolManager ABI —
 * event fragments only.
 *
 * V4 is a SINGLETON: every pool lives inside one PoolManager contract, keyed
 * by a bytes32 PoolId (keccak256 of the PoolKey). There is no per-pool
 * contract, so an event's emitter proves nothing about which pool it
 * belongs to — handlers MUST drop events whose contract is not a configured
 * manager (config.dex.v4PoolManagers).
 *
 * Swap amount signs are the MIRROR of V3: they are the swapper's balance
 * delta — negative = paid into the pool (exact-input side), positive =
 * received. `Initialize.fee == 0x800000` is the dynamic-fee flag, not a
 * real tier.
 *
 * Topic0 hashes were verified against the deployed manager
 * 0x8366a39cc670b4001a1121b8f6a443a643e40951 on 2026-08-22 (stored-logs
 * census: Swap 0x40e9cecb…, ModifyLiquidity 0xf208f491…, Initialize
 * 0xdd466e67… — canonical v4-core, no fork divergence). ModifyLiquidity is
 * included for decode completeness but NOT tracked in Stage 3: pool
 * "reserves" come from each Swap's post-swap sqrtPriceX96 + liquidity
 * instead (see SwapIndexer).
 */
export const UNISWAP_V4_POOL_MANAGER_ABI: readonly string[] = [
  "event Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick)",
  "event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)",
  "event ModifyLiquidity(bytes32 indexed id, address indexed sender, int24 tickLower, int24 tickUpper, int256 liquidityDelta, bytes32 salt)",
];

/** Verified topic0s — hardcoded so a fragment typo fails loudly in tests
 * (the SwapArchiveBackfiller V2/V3_SWAP_TOPIC idiom). */
export const V4_INITIALIZE_TOPIC =
  "0xdd466e674ea557f56295e2d0218a125ea4b4f0f6f3307b95f85e6110838d6438";
export const V4_SWAP_TOPIC =
  "0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f";
export const V4_MODIFY_LIQUIDITY_TOPIC =
  "0xf208f4912782fd25c7f114ca3723a2d5dd6f3bcc3ac8db5af63baa85f711d5ec";

/** The dynamic-fee sentinel in Initialize.fee — store feeTier NULL when set
 * (8388608 would render as "838.86%"). */
export const V4_DYNAMIC_FEE_FLAG = 0x800000;
