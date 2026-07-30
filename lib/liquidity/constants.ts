/** Official Uniswap deployments on Robinhood Chain (4663). */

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
export function formatFeePercent(feeUnits: number): string {
  return `${(feeUnits / 10_000).toFixed(2)}%`;
}
