import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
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

/** Turn API token strings like "GALA$Unit$none$none" or long IDs into a short display symbol. */
const MAX_SYMBOL_LENGTH = 14;
const GENERIC_PREFIXES = ["token", "asset"];

export function tokenDisplayName(raw: string | null | undefined): string {
  if (raw == null || raw === "") return "—";
  const s = String(raw).trim();
  if (!s) return "—";
  const parts = s.split("$").map((p) => p.trim()).filter(Boolean);
  const first = parts[0] ?? s;
  const useFirst = first.length <= MAX_SYMBOL_LENGTH && !GENERIC_PREFIXES.includes(first.toLowerCase());
  if (useFirst) {
    return first.length > MAX_SYMBOL_LENGTH ? first.slice(0, MAX_SYMBOL_LENGTH - 1) + "…" : first;
  }
  const third = parts[2];
  if (third && third.length <= MAX_SYMBOL_LENGTH && /^[a-zA-Z0-9]+$/.test(third)) {
    return third;
  }
  const fallback = first.length > MAX_SYMBOL_LENGTH ? first.slice(0, MAX_SYMBOL_LENGTH - 1) + "…" : first;
  return fallback || "—";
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
