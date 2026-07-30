/**
 * Canonical derivation for the letter-and-colour fallback token avatar.
 *
 * Fifteen components render the same avatar; the JSX shells differ (next/image
 * vs plain img, sizes, ring classes) and stay where they are, but all fifteen
 * derive the letter and the hue from the symbol, and that derivation had drifted
 * into four incompatible copies. These are the pure parts.
 *
 * The three hsl() saturation/lightness pairs in use (35/22 + 50/75, 25/18 +
 * 40/65, 25/15 + 50/65) are styling, not formatting, and are left alone.
 */

/**
 * Symbol with any leading "$" removed. Both helpers below key off this so the
 * letter and the colour always agree.
 */
function bareSymbol(symbol: string | null | undefined): string {
  return symbol == null ? "" : symbol.replace(/^\$+/, "");
}

/**
 * Uppercase initial for the avatar.
 *
 * Reproduces: PairTable:32, WatchlistBubbleList:60, BridgeMonitorClient:94,
 * LaunchesClient:117, GainersLosersClient:10, TopGainersSection:11,
 * HotPairsSection:33, NewLaunchesSection:92, DefiClient:40,
 * LiquidityWidget:42, lp-shared:38, SearchBox:60, search/page:26 — for symbols
 * that do not start with "$" — and LiveFeedClient:64, LatestTradeWidget:40,
 * TrendingClient:55, TrendingBanner:23, which already stripped it.
 */
export function tokenAvatarLetter(symbol: string | null | undefined): string {
  return (bareSymbol(symbol).slice(0, 1) || "?").toUpperCase();
}

/**
 * Stable 0-359 hue for the avatar background.
 *
 * Reproduces the `charCodeAt(0) * 17` formula used by thirteen of the fifteen
 * avatars, and fixes two defects:
 *  - TrendingBanner:23 keyed off `charCodeAt(1)`, which is NaN for a
 *    one-character symbol and produced `hsl(NaN 35% 22%)` — no background at all.
 *  - An empty symbol yielded NaN everywhere else too; it now yields 0.
 */
export function tokenAvatarHue(symbol: string | null | undefined): number {
  const bare = bareSymbol(symbol);
  if (bare === "") return 0;
  return (bare.charCodeAt(0) * 17) % 360;
}
