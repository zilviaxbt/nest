/**
 * Display formatting for the address-page balance hero. Pure, unit-tested.
 *
 * The hero headline shows a human ETH amount with the raw wei one click away,
 * so the display value may round — but it must never collapse to exponential
 * notation (noise for noobs) and must never hide that a dust balance exists.
 */
import { fromRaw } from "./format";

const LOCALE = "en-US";

/**
 * Wei string → hero ETH amount (no symbol). "—" for missing/malformed input,
 * grouped thousands for whales, fixed fractions in the human range, and
 * significant digits (never exponential) for dust.
 */
export function formatBalanceEth(wei: string | null | undefined): string {
  const raw = wei?.trim();
  if (!raw || !/^[0-9]+$/.test(raw)) return "—";
  const n = fromRaw(raw, 18);
  if (n === 0) return "0";
  if (n >= 1_000_000) return n.toLocaleString(LOCALE, { maximumFractionDigits: 0 });
  if (n >= 1) return n.toLocaleString(LOCALE, { maximumFractionDigits: 4 });
  if (n >= 0.0001) return n.toLocaleString(LOCALE, { maximumFractionDigits: 6 });
  // Dust: significant digits keep "0.000000000000000042" readable and honest.
  return n.toLocaleString(LOCALE, { maximumSignificantDigits: 4 });
}

/**
 * USD value for the hero: "—" when unknown/invalid (null price source, NaN,
 * negative), "$0.00" only for a true zero, "<$0.01" for dust that two decimals
 * would misreport as zero, grouped two-decimal dollars otherwise.
 */
export function formatBalanceUsd(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value) || value < 0) return "—";
  if (value === 0) return "$0.00";
  if (value < 0.005) return "<$0.01";
  return `$${value.toLocaleString(LOCALE, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
