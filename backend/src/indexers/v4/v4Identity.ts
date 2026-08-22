/**
 * V4 pool identity + normalization helpers — pure functions, node-testable.
 *
 * A v4 pool has no contract of its own: it is a bytes32 PoolId inside a
 * singleton PoolManager. The rest of Nest keys everything (pairs, swaps,
 * candles, stats, URLs) by a 20-byte address, and that assumption leaks well
 * past the DB (40-hex search heuristics, explorer routes, viem checksum
 * calls) — so v4 rows use a SYNTHETIC address: the first 20 bytes of the
 * PoolId. Truncating a keccak256 to 160 bits keeps collision odds
 * astronomically small, and the full PoolId rides along in `pairs.pool_id`
 * for state repair and log joins (the prefix is not reversible).
 */

import { V4_DYNAMIC_FEE_FLAG } from "../../indexer/abis/uniswapV4PoolManager";

const NATIVE_CURRENCY = "0x0000000000000000000000000000000000000000";

/** Synthetic pair address for a v4 PoolId: "0x" + its first 20 bytes. */
export function v4SyntheticAddress(poolId: string): string {
  return poolId.toLowerCase().slice(0, 42);
}

/**
 * v4 pools may hold native ETH as currency0 (address(0) sorts first). The
 * whole pricing/orientation stack keys on WRAPPED_NATIVE_ADDRESS, and token
 * metadata would eth_call symbol() on the zero address — normalize at the
 * boundary. Distinct PoolIds keep a real WETH pool and a native pool of the
 * same token as distinct rows.
 */
export function normalizeV4Currency(currency: string, wrappedNative: string): string {
  const c = currency.toLowerCase();
  return c === NATIVE_CURRENCY ? wrappedNative.toLowerCase() : c;
}

/**
 * Initialize.fee → stored feeTier. 0x800000 is the dynamic-fee flag, not a
 * tier — store null (8388608 would render as "838.86%").
 */
export function v4FeeTier(fee: number): number | null {
  return fee === V4_DYNAMIC_FEE_FLAG ? null : fee;
}

/**
 * V4 Swap amounts are the SWAPPER'S balance delta — negative = paid into the
 * pool (exact-input side), positive = received. The exact mirror of v3's
 * "positive = into the pool". Returns the unsigned in/out quads the swap
 * pipeline stores.
 */
export function v4Amounts(a0: bigint, a1: bigint): {
  amount0In: bigint;
  amount1In: bigint;
  amount0Out: bigint;
  amount1Out: bigint;
} {
  return {
    amount0In: a0 < 0n ? -a0 : 0n,
    amount1In: a1 < 0n ? -a1 : 0n,
    amount0Out: a0 > 0n ? a0 : 0n,
    amount1Out: a1 > 0n ? a1 : 0n,
  };
}

/**
 * Virtual reserves at the current price from the Swap event's post-swap
 * state: reserve0 = L·2^96 / sqrtP, reserve1 = L·sqrtP / 2^96. Exact for
 * full-range liquidity near the tick (launch pools); an approximation
 * elsewhere — good enough for TVL/depth/dust checks, and it costs zero RPC.
 * Returns null when the pool reports no active liquidity (a custom-accounting
 * hook can emit liquidity=0 — leave reserves alone rather than zeroing a
 * priced pool).
 */
export function v4VirtualReserves(
  liquidity: bigint,
  sqrtPriceX96: bigint,
): { reserve0: bigint; reserve1: bigint } | null {
  if (liquidity <= 0n || sqrtPriceX96 <= 0n) return null;
  const Q96 = 1n << 96n;
  return {
    reserve0: (liquidity * Q96) / sqrtPriceX96,
    reserve1: (liquidity * sqrtPriceX96) / Q96,
  };
}
