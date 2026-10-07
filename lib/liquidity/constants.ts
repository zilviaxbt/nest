/** Official Uniswap deployments on Robinhood Chain (4663). */

import { encodeAbiParameters, getAddress, getContractAddress, keccak256, type Address } from "viem";

export const RH_CHAIN_ID = 4663;

export const WETH_ADDRESS =
  "0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73" as const;

export const V2_FACTORY =
  "0x8bcEaA40B9AcdfAedF85AdF4FF01F5Ad6517937f" as const;
export const V2_ROUTER =
  "0x89e5DB8B5aA49aA85AC63f691524311AEB649eba" as const;

export const V3_FACTORY =
  "0x1f7d7550B1b028f7571E69A784071F0205FD2EfA" as const;
export const V3_POSITION_MANAGER =
  "0x73991a25C818Bf1f1128dEAaB1492D45638DE0D3" as const;

/**
 * keccak256 of the v3 pool's creation code. The factory deploys every pool with
 * CREATE2 under it, so a pool's address follows from (token0, token1, fee). This
 * is the canonical Uniswap value; production's indexed official pools all match
 * it (checked 2026-10-07).
 */
export const V3_POOL_INIT_CODE_HASH =
  "0xe34f199b19b2b4f47f68442619d555527d244f78a3297ea89325f843f87b8b54" as const;

/**
 * The official v3 factory's pool for a pair and fee tier, derived the way the
 * factory deploys it, so no read is needed. Every NFT the position manager holds
 * is in one of these pools. It only picks which pool to open: a send still asks
 * the factory itself (assertPoolIdentity), so a wrong address fails closed.
 */
export function v3PoolAddress(tokenA: string, tokenB: string, fee: number): Address {
  const [token0, token1] =
    tokenA.toLowerCase() < tokenB.toLowerCase()
      ? [getAddress(tokenA), getAddress(tokenB)]
      : [getAddress(tokenB), getAddress(tokenA)];
  const salt = keccak256(
    encodeAbiParameters(
      [{ type: "address" }, { type: "address" }, { type: "uint24" }],
      [token0, token1, fee],
    ),
  );
  return getContractAddress({ opcode: "CREATE2", from: V3_FACTORY, salt, bytecodeHash: V3_POOL_INIT_CODE_HASH });
}

export const UNSUPPORTED_DEX_MESSAGE =
  "This pool is on a DEX this app cannot route to, so liquidity actions are disabled " +
  "for it. Use that DEX's own interface.";

/**
 * Whether liquidity actions can reach a pool, judged from its factory.
 *
 * The chain runs more than one Uniswap-V2-compatible factory — backend/.env
 * configures two — and only the pair above has a router here. A pool from the other
 * one is listed and priced perfectly well, but its LP cannot be added to or removed
 * through this app, so the UI needs to say that up front instead of offering a
 * button that always fails.
 *
 * "unknown" is a real answer: the DexScreener adapter reports an empty factory for
 * every pool, so it cannot be judged from the DTO and only the on-chain identity
 * assertion can decide.
 */
export function poolRoutingSupport(
  factory: string | null | undefined,
): "supported" | "unsupported" | "unknown" {
  if (!factory) return "unknown";
  const f = factory.toLowerCase();
  if (f === V2_FACTORY.toLowerCase() || f === V3_FACTORY.toLowerCase()) return "supported";
  return "unsupported";
}

/** Fee tier → tick spacing (Uniswap V3). */
export function tickSpacingForFee(fee: number): number {
  if (fee <= 100) return 1;
  if (fee <= 500) return 10;
  if (fee <= 3000) return 60;
  return 200;
}

/** Full-range ticks aligned to spacing. */
export function fullRangeTicks(fee: number): { tickLower: number; tickUpper: number } {
  const spacing = tickSpacingForFee(fee);
  const MIN = -887272;
  const MAX = 887272;
  const tickLower = Math.ceil(MIN / spacing) * spacing;
  const tickUpper = Math.floor(MAX / spacing) * spacing;
  return { tickLower, tickUpper };
}

/** Display Uniswap fee units as percent string (3000 → "0.30%"). */
export function formatFeePercent(feeUnits: number | null | undefined): string {
  // An unknown tier reads as unknown. Defaulting to 0.30% here is how every pool
  // came to be labelled "0.30%" regardless of what it actually charges.
  if (feeUnits == null || !Number.isFinite(feeUnits)) return "—";
  return `${(feeUnits / 10_000).toFixed(2)}%`;
}
