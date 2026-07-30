import { formatUnits, parseUnits } from "viem";

/**
 * Base-unit math helpers. On-chain amounts are ALWAYS handled as base-unit
 * integer strings / bigints. Floating-point is never used for token quantities.
 */

/** Convert a human decimal string to a base-unit integer string. Throws on invalid input. */
export function toBaseUnits(human: string, decimals: number): string {
  const trimmed = human.trim();
  if (trimmed === "" || !/^\d*\.?\d*$/.test(trimmed) || trimmed === ".") {
    throw new Error("Invalid amount");
  }
  return parseUnits(trimmed as `${number}`, decimals).toString();
}

/** True when a human decimal string is a valid, positive amount. */
export function isValidPositiveAmount(human: string, decimals: number): boolean {
  try {
    const base = toBaseUnits(human, decimals);
    return BigInt(base) > BigInt(0);
  } catch {
    return false;
  }
}

/** Convert a base-unit integer string to a full-precision decimal string. */
export function fromBaseUnits(base: string, decimals: number): string {
  return formatUnits(BigInt(base), decimals);
}

/**
 * Human-friendly display of a base-unit amount, trimmed to `maxFractionDigits`
 * significant fractional digits without floating point rounding artifacts.
 */
export function formatTokenAmount(
  base: string,
  decimals: number,
  maxFractionDigits = 6
): string {
  const full = fromBaseUnits(base, decimals);
  const [whole, frac = ""] = full.split(".");
  if (frac === "") return whole;
  const trimmed = frac.slice(0, maxFractionDigits).replace(/0+$/, "");
  return trimmed ? `${whole}.${trimmed}` : whole;
}

/** Basis points to a percent display, e.g. 15 -> "0.15%". */
export function bpsToPercent(bps: number): string {
  return `${(bps / 100).toFixed(2)}%`;
}
