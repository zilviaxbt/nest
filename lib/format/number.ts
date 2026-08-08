/**
 * Canonical non-currency display formatting: numeric coercion, percentages and
 * compact token/balance amounts.
 *
 * Every exported function documents the hand-rolled local helpers it reproduces,
 * so a migration can be checked against a known target instead of eyeballed.
 * "Reproduces" means identical output for every finite value: the variants fed
 * NaN and ±Infinity straight into `toFixed` and rendered "NaN%" or "InfinityB",
 * whereas everything here reports them as missing. Where a doc says a variant is
 * "fixed", the canonical output differs on purpose.
 */

/** Rendered wherever a value is missing or non-finite. */
export const EM_DASH = "—";

/**
 * Parse an API value (numbers arrive as strings from several endpoints) into a
 * finite number, or null.
 *
 * Reproduces: WatchlistBubbleList:22, LaunchesClient:14, trade-display:170,
 * SwapFlowBar:24, PairTable:19, PairCard:10, LiveFeedClient:38,
 * PairMarketPanel:89, NewLaunchesSection:11, LatestTradeWidget:11,
 * PairDetailClient:131, ChartInsightsPanel:26, TrendingClient:37.
 *
 * Unlike the `Number.isNaN`-only variants this rejects ±Infinity, which those
 * passed straight through into `toFixed` and rendered as "$InfinityB". Call
 * sites that want a numeric fallback use `toFiniteNumber(v) ?? 0`
 * (TrendingBanner:52, HotPairsSection:12, sort-pools:11).
 */
export function toFiniteNumber(v: string | number | null | undefined): number | null {
  if (v == null) return null;
  const n = typeof v === "string" ? parseFloat(v) : v;
  return Number.isFinite(n) ? n : null;
}

export type PercentOptions = {
  /** Fraction digits below the ±1000 collapse. Defaults to 2. */
  decimals?: number;
};

/**
 * Signed percent change that drops to whole numbers once it passes ±1000%, so a
 * "+12345.67%" pump does not blow up a narrow column.
 *
 * Reproduces: WatchlistBubbleList:54, GainersLosersClient:34,
 * TopGainersSection:24, and — with `{ decimals: 1 }` — HotPairsSection:27.
 * Zero renders "0.00%" (no plus), matching all four.
 */
export function formatPercentCompact(
  value: string | number | null | undefined,
  options?: PercentOptions
): string {
  const n = toFiniteNumber(value);
  if (n == null) return EM_DASH;
  const digits = Math.abs(n) >= 1000 ? 0 : options?.decimals ?? 2;
  return `${n > 0 ? "+" : ""}${n.toFixed(digits)}%`;
}

/**
 * Signed percent at a fixed precision, with no magnitude collapse.
 *
 * Reproduces: DefiClient:126. Distinct from `lib/utils.formatPercent`, which
 * signs zero as "+0.00%".
 */
export function formatPercentPrecise(
  value: string | number | null | undefined,
  options?: PercentOptions
): string {
  const n = toFiniteNumber(value);
  if (n == null) return EM_DASH;
  return `${n > 0 ? "+" : ""}${n.toFixed(options?.decimals ?? 2)}%`;
}

/**
 * Unsigned yield percent whose precision shrinks as the number grows. Only
 * positive rates are meaningful, so zero and below render as em dash.
 *
 * Reproduces: DefiClient:119, LiquidityWidget:28.
 */
export function formatAprPercent(value: string | number | null | undefined): string {
  const n = toFiniteNumber(value);
  if (n == null || n <= 0) return EM_DASH;
  if (n >= 1000) return `${n.toFixed(0)}%`;
  if (n >= 10) return `${n.toFixed(1)}%`;
  return `${n.toFixed(2)}%`;
}

/**
 * Magnitude at which compaction stops and clamps instead.
 *
 * `Number.prototype.toFixed` silently switches to exponential notation at 1e21,
 * so a big enough value used to render as the literal string "$3.79e+41B" — real
 * screener output for a token whose `totalSupply` sits near uint256 max. Every
 * compact formatter clamps here so no exponent can reach a screen, and so a
 * single junk token cannot stretch a table column arbitrarily wide.
 */
export const COMPACT_CEILING = 1e15;

/**
 * The clamp marker for a value past `COMPACT_CEILING`. Negatives read "<-999T"
 * ("less than minus 999 trillion") so the bound still points the right way.
 */
export function compactCeilingLabel(negative: boolean, currency = false): string {
  const money = currency ? "$" : "";
  return negative ? `<-${money}999T` : `>${money}999T`;
}

/** Suffix a magnitude with T/B/M/K, or null when it is below 1000. */
function suffixed(abs: number): string | null {
  if (abs >= 1e12) return `${(abs / 1e12).toFixed(2)}T`;
  if (abs >= 1e9) return `${(abs / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${(abs / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `${(abs / 1e3).toFixed(1)}K`;
  return null;
}

/**
 * Compact token quantity or balance, negatives signed.
 *
 * Reproduces: WalletClient:76 (`formatBalance`) for every finite non-zero value,
 * and fixes its zero case, which fell through to `toFixed(6)` and rendered
 * "0.000000".
 *
 * This is deliberately NOT a replacement for `lib/utils.formatNumber` — that one
 * uses 2-decimal thousands and a 4-decimal tail and stays the single winner for
 * unsigned suffixed numbers. Use this only where the sign matters or where
 * sub-0.0001 quantities must stay readable.
 */
export function formatSignedAmount(value: string | number | null | undefined): string {
  const n = toFiniteNumber(value);
  if (n == null) return EM_DASH;
  if (n === 0) return "0";
  const abs = Math.abs(n);
  if (abs >= COMPACT_CEILING) return compactCeilingLabel(n < 0);
  const tail = abs >= 1 ? abs.toFixed(2) : abs >= 0.0001 ? abs.toFixed(4) : abs.toFixed(6);
  return `${n < 0 ? "-" : ""}${suffixed(abs) ?? tail}`;
}

/**
 * Compact token quantity as a delta: positives carry an explicit "+", zero is
 * not a delta and renders as em dash. Sub-unit amounts get six decimals rather
 * than four — on a swap row the exact amount is the point.
 *
 * Reproduces: PairDetailClient:157 (`formatAmt`) for every finite |v| < 1e9;
 * adds the B tier that variant lacked, so 1.23e9 reads "+1.23B" rather than
 * "+1230.00M".
 */
export function formatDeltaAmount(value: string | number | null | undefined): string {
  const n = toFiniteNumber(value);
  if (n == null || n === 0) return EM_DASH;
  const abs = Math.abs(n);
  if (abs >= COMPACT_CEILING) return compactCeilingLabel(n < 0);
  const tail = abs >= 1 ? abs.toFixed(2) : abs.toFixed(6);
  return `${n > 0 ? "+" : "-"}${suffixed(abs) ?? tail}`;
}

/**
 * Wallet/pool balance where "nothing" is a real, displayable zero rather than a
 * blank. Thousands carry 2 decimals here (not 1) and sub-unit balances keep 4
 * significant digits, so dust stays visible in a token picker.
 *
 * Reproduces: lp-shared:19 (`formatBal`), PoolLiquidityChart:23 (`formatAmt`) —
 * except that both stopped at "M", so a billion read "1000.00M" and a pool
 * holding a max-supply meme token ran off the end of the column (and past 1e21,
 * out of `toFixed` entirely). B and T tiers and the shared ceiling are new.
 */
export function formatTokenBalance(value: string | number | null | undefined): string {
  const n = toFiniteNumber(value);
  if (n == null || n <= 0) return "0";
  if (n >= COMPACT_CEILING) return compactCeilingLabel(false);
  if (n >= 1e12) return `${(n / 1e12).toFixed(2)}T`;
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(2)}K`;
  if (n >= 1) return n.toFixed(4);
  return n.toPrecision(4);
}
