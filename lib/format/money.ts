/**
 * Canonical USD display formatting.
 *
 * The app grew twenty-four hand-rolled `formatUsd`/`formatPrice` variants whose
 * outputs genuinely differ. These functions are the equivalence classes of that
 * set: each doc comment names the local variants it reproduces, so a call site
 * can be moved without changing what a user sees.
 *
 * Three conventions are applied everywhere. "Reproduces" in the docs below means
 * identical output for every finite, non-negative value; these are the only
 * cross-cutting differences:
 *  - Locale is pinned to "en-US". Several variants passed `undefined`, making
 *    grouping and decimal separators depend on the viewer's browser.
 *  - ±Infinity and NaN are treated as missing. The variants fed them to
 *    `toFixed` and rendered "$InfinityB" / "$NaN" / "$∞".
 *  - Negatives are signed, e.g. "-$1.2K". The variants disagreed wildly here —
 *    "—", "<$0.01", "$-1234.5678", or a silently dropped sign — because none of
 *    their call sites passes a negative. Check that before migrating one that
 *    could.
 */

import { COMPACT_CEILING, EM_DASH, compactCeilingLabel, toFiniteNumber } from "./number";

const LOCALE = "en-US";

export type UsdCompactOptions = {
  /** Rendered for a missing, non-finite or zero value. Defaults to "—". */
  empty?: string;
};

/** Formats the sub-1000 remainder, including the leading "$". */
type UsdTail = (abs: number) => string;

/**
 * Shared T/B/M/K compaction. Negatives are signed ("-$1.5K"); the tail decides
 * how the sub-1000 remainder reads. Anything past `COMPACT_CEILING` clamps to
 * ">$999T" rather than compacting — see that constant for why.
 */
function compactUsd(
  value: string | number | null | undefined,
  empty: string,
  zeroIsEmpty: boolean,
  tail: UsdTail
): string {
  const n = toFiniteNumber(value);
  if (n == null) return empty;
  if (n === 0) return zeroIsEmpty ? empty : tail(0);
  const sign = n < 0 ? "-" : "";
  const abs = Math.abs(n);
  if (abs >= COMPACT_CEILING) return compactCeilingLabel(n < 0, true);
  if (abs >= 1e12) return `${sign}$${(abs / 1e12).toFixed(2)}T`;
  if (abs >= 1e9) return `${sign}$${(abs / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${sign}$${(abs / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `${sign}$${(abs / 1e3).toFixed(1)}K`;
  return `${sign}${tail(abs)}`;
}

/**
 * Market cap / TVL / volume. Compacts to B/M/K and keeps sub-dollar amounts
 * readable down to a millionth of a dollar. Zero is "nothing to show".
 *
 * Reproduces: WatchlistBubbleList:34, LaunchesClient:90, PairTable:61,
 * TrendingClient:43, NewLaunchesSection:80 — and HotPairsSection:18 for
 * v >= 0.0001, below which that variant bottomed out at "$0.0000".
 */
export function formatUsdCompact(
  value: string | number | null | undefined,
  options?: UsdCompactOptions
): string {
  return compactUsd(value, options?.empty ?? EM_DASH, true, (abs) => {
    if (abs >= 1) return `$${abs.toFixed(2)}`;
    if (abs >= 0.0001) return `$${abs.toFixed(4)}`;
    return `$${abs.toFixed(6)}`;
  });
}

/**
 * Trade size / liquidity where cents are the smallest unit worth printing and
 * anything smaller collapses to a floor marker. Sub-cent negatives read
 * "-<$0.01".
 *
 * Reproduces: LiveFeedClient:44, SwapFlowBar:30, DefiClient:111,
 * LiquidityWidget:20, BridgeMonitorClient:46 — and, with `{ empty: "" }`,
 * LatestTradeWidget:17. All but BridgeMonitorClient stopped at "M", so a value
 * over $1B now reads "$1.23B" instead of "$1230.00M".
 */
export function formatUsdCompactCents(
  value: string | number | null | undefined,
  options?: UsdCompactOptions
): string {
  return compactUsd(value, options?.empty ?? EM_DASH, true, (abs) =>
    abs >= 0.01 ? `$${abs.toFixed(2)}` : "<$0.01"
  );
}

/**
 * Like `formatUsdCompactCents` but spells out sub-cent amounts instead of
 * flooring them — used where the exact dust value is the point.
 *
 * Reproduces: PairDetailClient:137.
 */
export function formatUsdCompactMicro(
  value: string | number | null | undefined,
  options?: UsdCompactOptions
): string {
  return compactUsd(value, options?.empty ?? EM_DASH, true, (abs) =>
    abs >= 0.01 ? `$${abs.toFixed(2)}` : `$${abs.toFixed(6)}`
  );
}

/**
 * Compact USD for stat strips, where zero is a real reading ("$0.00") rather
 * than missing data.
 *
 * Reproduces: DexStatsWidget:3.
 */
export function formatUsdCompactPlain(
  value: string | number | null | undefined,
  options?: UsdCompactOptions
): string {
  return compactUsd(
    value,
    options?.empty ?? EM_DASH,
    false,
    (abs) => `$${abs.toFixed(2)}`
  );
}

/**
 * Per-token USD price. Grouped thousands above $1000, then progressively more
 * decimals down to eight for long-tail tokens. Only positive prices exist, so
 * zero and below are missing data.
 *
 * Every band renders a FIXED decimal count (docs/AURORA.md → Typography:
 * the 44px masthead price is live — "tnum + fixed decimals, zero reflow" —
 * and this is the formatter behind it). The >= $1000 band pins two decimals;
 * `maximumFractionDigits` alone dropped trailing zeros, so an ETH-class
 * masthead jittered between "$3,401.5" / "$3,401.52" / "$3,402" on ticks.
 *
 * Reproduces: PairDetailClient:148 (`formatTokenPrice`),
 * NestfolioHoldingsWidget:21 (`formatTokenPrice`), and PairMarketPanel:109
 * (`formatUsdPrice`) for v >= 0.0001.
 */
export function formatUsdPrice(value: string | number | null | undefined): string {
  const n = toFiniteNumber(value);
  if (n == null || n <= 0) return EM_DASH;
  if (n >= 1000)
    return `$${n.toLocaleString(LOCALE, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })}`;
  if (n >= 1) return `$${n.toFixed(2)}`;
  if (n >= 0.01) return `$${n.toFixed(4)}`;
  if (n >= 0.0001) return `$${n.toFixed(6)}`;
  return `$${n.toFixed(8)}`;
}

/**
 * Price for narrow columns and cards: whole dollars above $1000, no grouping.
 *
 * Reproduces: WatchlistBubbleList:45, PairTable:72, TopGainersSection:29
 * (all three `formatPrice`).
 */
export function formatUsdPriceShort(value: string | number | null | undefined): string {
  const n = toFiniteNumber(value);
  if (n == null || n <= 0) return EM_DASH;
  if (n >= 1000) return `$${n.toFixed(0)}`;
  if (n >= 1) return `$${n.toFixed(2)}`;
  if (n >= 0.0001) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(8)}`;
}

/**
 * Whole dollars with grouped thousands, no compaction. For thresholds and tier
 * ladders, where "$25,000" is the number people recognise.
 *
 * Reproduces: GuildWidget:16 (the component was removed with Guilds, 2026-10-06).
 */
export function formatUsdWhole(value: string | number | null | undefined): string {
  const n = toFiniteNumber(value);
  if (n == null) return EM_DASH;
  return `$${n.toLocaleString(LOCALE, { maximumFractionDigits: 0 })}`;
}

/**
 * Grouped dollars with up to two decimals, trailing zeros dropped ("$0",
 * "$1,234.57").
 *
 * Reproduces: lib/explorer/format.ts:76 (`formatUsd`).
 */
export function formatUsdLoose(value: string | number | null | undefined): string {
  const n = toFiniteNumber(value);
  if (n == null) return EM_DASH;
  return `$${n.toLocaleString(LOCALE, { maximumFractionDigits: 2 })}`;
}

/**
 * Grouped dollars, always exactly two decimals.
 *
 * Reproduces: FeeTierNotice:7.
 */
export function formatUsdCents(value: string | number | null | undefined): string {
  const n = toFiniteNumber(value);
  if (n == null) return EM_DASH;
  return `$${n.toLocaleString(LOCALE, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

/**
 * `formatUsdCents` with a sub-cent floor, for swap-widget value lines where an
 * honest "$0.00" would look like a bug. Negative input is not meaningful here
 * and is treated as missing.
 *
 * Matches lib/swap/widget-logic.ts:157 (`formatUsd`) for every value it renders;
 * that one returns `undefined` rather than "—" so its callers can render
 * nothing, which is why it has not been folded in here.
 */
export function formatUsdCentsFloor(value: string | number | null | undefined): string {
  const n = toFiniteNumber(value);
  if (n == null || n < 0) return EM_DASH;
  if (n === 0) return "$0.00";
  if (n < 0.01) return "<$0.01";
  return formatUsdCents(n);
}
