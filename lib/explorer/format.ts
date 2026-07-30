/** Shared display formatting for Nest Explorer. Pure, no side effects. */

/**
 * Chain-native currency symbol for display. Inlined at build time by Next.js, so
 * it works in both server and client components. Detail pages (block/tx/lists)
 * fetch single resources whose DTOs don't carry the symbol, so they read this
 * constant instead of hardcoding "ETH". Falls back to "ETH" when unset.
 */
export const NATIVE_SYMBOL = process.env.NEXT_PUBLIC_NATIVE_CURRENCY_SYMBOL || "ETH";

export function shortenAddress(address: string | null | undefined, size = 4): string {
  if (!address) return "";
  if (address.length <= size * 2 + 2) return address;
  return `${address.slice(0, size + 2)}…${address.slice(-size)}`;
}

export function shortenHash(hash: string | null | undefined, size = 6): string {
  return shortenAddress(hash, size);
}

/** Relative age from a unix-seconds timestamp. */
export function timeAgo(tsSeconds: number | null | undefined): string {
  if (!tsSeconds) return "—";
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - tsSeconds);
  if (diff < 5) return "just now";
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

export function formatTimestamp(tsSeconds: number | null | undefined): string {
  if (!tsSeconds) return "—";
  return new Date(tsSeconds * 1000).toLocaleString();
}

/** Convert a raw base-unit string to a human number using decimals. */
export function fromRaw(raw: string | null | undefined, decimals: number | null | undefined): number {
  if (!raw) return 0;
  const dec = decimals ?? 18;
  try {
    const bi = BigInt(raw);
    const base = 10n ** BigInt(Math.max(0, Math.min(dec, 36)));
    const whole = bi / base;
    const frac = bi % base;
    return Number(whole) + Number(frac) / Number(base);
  } catch {
    const n = Number(raw) / 10 ** dec;
    return Number.isFinite(n) ? n : 0;
  }
}

export function formatAmount(raw: string | null | undefined, decimals: number | null | undefined, maxFrac = 4): string {
  const n = fromRaw(raw, decimals);
  return formatNumber(n, maxFrac);
}

export function formatNumber(n: number | null | undefined, maxFrac = 4): string {
  if (n == null || !Number.isFinite(n)) return "—";
  if (n === 0) return "0";
  if (Math.abs(n) < 0.0001) return n.toExponential(2);
  if (Math.abs(n) >= 1_000_000) return n.toLocaleString(undefined, { maximumFractionDigits: 0 });
  return n.toLocaleString(undefined, { maximumFractionDigits: maxFrac });
}

/** Native value (wei string) → e.g. "1.2345 ETH". */
export function formatNative(wei: string | null | undefined, symbol = "ETH", maxFrac = 5): string {
  return `${formatAmount(wei, 18, maxFrac)} ${symbol}`;
}

export function formatGwei(wei: string | null | undefined): string {
  if (!wei) return "—";
  return `${formatAmount(wei, 9, 2)} Gwei`;
}

export function formatUsd(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return `$${value.toLocaleString(undefined, { maximumFractionDigits: 2 })}`;
}
