import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";
import { formatUnits } from "viem";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/** Convert raw on-chain token amount (wei) to a human-readable float. */
export function rawTokenToNumber(
  raw: string | number | null | undefined,
  decimals = 18
): number | null {
  if (raw == null || raw === "") return null;
  try {
    const whole = String(raw).split(".")[0];
    if (!whole || !/^\d+$/.test(whole)) return null;
    const n = Number(formatUnits(BigInt(whole), decimals));
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

export function formatNumber(n: number | string | null | undefined): string {
  if (n == null) return "—";
  const num = typeof n === "string" ? parseFloat(n) : n;
  if (Number.isNaN(num)) return "—";
  if (num >= 1e9) return (num / 1e9).toFixed(2) + "B";
  if (num >= 1e6) return (num / 1e6).toFixed(2) + "M";
  if (num >= 1e3) return (num / 1e3).toFixed(2) + "K";
  if (num >= 1) return num.toFixed(2);
  if (num > 0) return num.toFixed(4);
  return "0";
}

export function formatPercent(n: number | string | null | undefined): string {
  if (n == null) return "—";
  const num = typeof n === "string" ? parseFloat(n) : n;
  if (Number.isNaN(num)) return "—";
  const sign = num >= 0 ? "+" : "";
  return sign + num.toFixed(2) + "%";
}

/** Turn API token strings like "WETH$Unit$none$none" or asset IDs like
 *  "Token/Unit/USDG/eth:..." into a short display symbol.
 *
 *  Handles both `$`-separated (pool token fields) and `/`-separated (asset_id) formats.
 *  Structure: collection / category / type / additionalKey
 *  - If collection is meaningful (not "Token", "Asset"), use it: "WETH", "Wrapped Ether"
 *  - Otherwise fall back to type (3rd segment): "USDG" from "Token/Unit/USDG/..."
 */
const MAX_SYMBOL_LENGTH = 14;
const GENERIC_PREFIXES = ["token", "asset"];
const FILLER_VALUES = ["unit", "none", "null", ""];

export function tokenDisplayName(raw: string | null | undefined): string {
  if (raw == null || raw === "") return "—";
  const s = String(raw).trim();
  if (!s) return "—";

  // Split by either `$` or `/` depending on which separator is present
  const sep = s.includes("$") ? "$" : s.includes("/") ? "/" : null;
  const parts = sep
    ? s.split(sep).map((p) => p.trim()).filter(Boolean)
    : [s];

  const first = parts[0] ?? s;

  // If first segment is short & meaningful (not generic), use it
  const isGeneric = GENERIC_PREFIXES.includes(first.toLowerCase());
  if (!isGeneric && first.length <= MAX_SYMBOL_LENGTH) {
    return first;
  }

  // First is generic or too long — try the type (3rd segment, index 2)
  const third = parts[2];
  if (
    third &&
    !FILLER_VALUES.includes(third.toLowerCase()) &&
    third.length <= MAX_SYMBOL_LENGTH &&
    /^[a-zA-Z0-9]+$/.test(third)
  ) {
    return third;
  }

  // Try the category (2nd segment)
  const second = parts[1];
  if (
    second &&
    !FILLER_VALUES.includes(second.toLowerCase()) &&
    second.length <= MAX_SYMBOL_LENGTH &&
    /^[a-zA-Z0-9]+$/.test(second)
  ) {
    return second;
  }

  // Fallback: truncate the first segment
  if (first.length > MAX_SYMBOL_LENGTH) {
    return first.slice(0, MAX_SYMBOL_LENGTH - 1) + "…";
  }
  return first || "—";
}

const SLASH_PLACEHOLDER = "~";

/** Encode pool_name for URL path: no literal slashes so Next.js matches one segment. */
export function encodePoolNameForUrl(poolName: string): string {
  return encodeURIComponent(poolName).replace(/%2F/gi, SLASH_PLACEHOLDER);
}

/** Decode pool_name from URL path segment. */
export function decodePoolNameFromUrl(segment: string): string {
  try {
    const withSlash = segment.replace(new RegExp(SLASH_PLACEHOLDER, "g"), "%2F");
    return decodeURIComponent(withSlash);
  } catch {
    return segment;
  }
}
