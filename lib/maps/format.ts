import { formatNumber } from "@/lib/utils";

export function shortenAddress(address: string, head = 6, tail = 4): string {
  if (address.length <= head + tail + 2) return address;
  return `${address.slice(0, head)}…${address.slice(-tail)}`;
}

export function isValidAddress(input: string): boolean {
  return /^0x[a-fA-F0-9]{40}$/.test(input.trim());
}

export function formatUsd(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  if (value >= 1e9) return `$${(value / 1e9).toFixed(2)}B`;
  if (value >= 1e6) return `$${(value / 1e6).toFixed(2)}M`;
  if (value >= 1e3) return `$${(value / 1e3).toFixed(2)}K`;
  return `$${value.toFixed(2)}`;
}

export function formatBalanceDisplay(
  balance: string,
  balanceUsd: number | null | undefined,
): string {
  if (balanceUsd != null && Number.isFinite(balanceUsd)) {
    return formatUsd(balanceUsd);
  }
  const n = parseFloat(balance);
  if (Number.isFinite(n) && n > 0) return formatNumber(n);
  return "—";
}

export function formatTimestamp(ts: number): string {
  if (!ts) return "—";
  return new Date(ts).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function formatTokenAmount(raw: string | undefined, decimals = 18): string {
  if (!raw) return "—";
  try {
    const n = Number(raw) / 10 ** decimals;
    return formatNumber(n);
  } catch {
    return raw;
  }
}

export function formatShare(share: number | undefined): string {
  if (share == null) return "—";
  return `${(share * 100).toFixed(2)}%`;
}
