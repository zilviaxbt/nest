/**
 * pools.trade launchpad ABI — event fragments only.
 *
 * pools.trade launches HOOKLESS v4 pools (hooks=0x0, fee 2500, tickSpacing
 * 25 current / 60 original, currency0 = native ETH), so hook-keyed
 * attribution can never see them. Their launchpad contracts instead emit
 * `TokenLaunched` carrying the PoolId AND the full PoolKey — the direct
 * token↔pool join (launches.pool = the PoolId's synthetic address).
 *
 * Field layout CHAIN-VERIFIED 2026-08-23 against the box's stored logs
 * (topic1 = poolId, topic2 = token, topic3 = creator; data = 5-word
 * PoolKey with token echoed as currency1):
 *   topic0 0x3b3d2bafdcae274a232217e1f80ee4305d3af6aa25c8b14b1681bd68d18042a4
 *
 * NOTE the event NAME collides with NOXA's TokenLaunched — the dispatcher
 * fans by name, so BOTH handlers see both shapes; each filters by
 * `event.abi` + its own contract allowlist.
 */
export const POOLS_TRADE_LAUNCHPAD_ABI: readonly string[] = [
  "event TokenLaunched(bytes32 indexed poolId, address indexed token, address indexed creator, (address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key)",
];

/** Verified topic0 — hardcoded so a fragment typo fails loudly in tests. */
export const POOLS_TRADE_TOKEN_LAUNCHED_TOPIC =
  "0x3b3d2bafdcae274a232217e1f80ee4305d3af6aa25c8b14b1681bd68d18042a4";
