/**
 * Display formatting local to the War Room. Missing/unknown is always an em
 * dash — the map never fabricates a number it does not have.
 */

export const DASH = "—";

export function fmtInt(n: number | null | undefined): string {
  return n == null ? DASH : Math.round(n).toLocaleString("en-US");
}

/** Per-minute rate: one decimal while small, whole numbers once it grows. */
export function fmtRate(n: number | null | undefined): string {
  if (n == null) return DASH;
  return n >= 100 ? Math.round(n).toLocaleString("en-US") : n.toFixed(1);
}

export function fmtMs(n: number | null | undefined): string {
  return n == null ? DASH : `${Math.round(n)}ms`;
}

export function fmtPct(n: number | null | undefined, digits = 1): string {
  return n == null ? DASH : `${n.toFixed(digits)}%`;
}

export function fmtBytes(n: number | null | undefined): string {
  if (n == null) return DASH;
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${Math.round(n)} B`;
}

export function fmtDuration(sec: number | null | undefined): string {
  if (sec == null || sec < 0) return DASH;
  const s = Math.round(sec);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

export function fmtUsd(n: number | null | undefined): string {
  if (n == null) return DASH;
  return `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
