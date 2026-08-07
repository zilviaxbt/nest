/**
 * Canonical display formatting for the whole app. Import from here:
 *
 *   import { formatUsdCompact, formatTimeAgo } from "@/lib/format";
 *
 * Scope and how this relates to the two pre-existing `formatNumber` exports:
 *  - Anything with a "$" belongs in ./money. There is no other source.
 *  - Percentages, APRs, signed token amounts, relative time and the token-avatar
 *    letter/hue belong in ./number, ./time and ./avatar.
 *  - `lib/utils.formatNumber` stays the single winner for unsigned bare numbers
 *    with K/M/B suffixes, and `lib/explorer/format.formatNumber` stays the
 *    winner for locale-grouped explorer tables. This module deliberately does
 *    not re-implement either; `formatSignedAmount` covers only the signed /
 *    high-precision cases neither can express.
 */

export {
  formatUsdCents,
  formatUsdCentsFloor,
  formatUsdCompact,
  formatUsdCompactCents,
  formatUsdCompactMicro,
  formatUsdCompactPlain,
  formatUsdLoose,
  formatUsdPrice,
  formatUsdPriceShort,
  formatUsdWhole,
  type UsdCompactOptions,
} from "./money";

export {
  EM_DASH,
  formatAprPercent,
  formatDeltaAmount,
  formatPercentCompact,
  formatPercentPrecise,
  formatSignedAmount,
  formatTokenBalance,
  toFiniteNumber,
  type PercentOptions,
} from "./number";

export { formatTimeAgo, type TimeAgoOptions } from "./time";

export { tokenAccentTriple, tokenAvatarHue, tokenAvatarLetter } from "./avatar";
