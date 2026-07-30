import { formatUnits } from "ethers";

/**
 * Convert a raw on-chain integer (wei-like) into a human float, given decimals.
 * Precision-lossy by design — used only for display/analytics values, never for
 * re-deriving on-chain state. Returns 0 on bad input.
 */
export function rawToNumber(raw: string | bigint, decimals: number): number {
  try {
    return Number(formatUnits(raw, decimals));
  } catch {
    return 0;
  }
}
