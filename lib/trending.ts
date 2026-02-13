/**
 * Shared trending token definitions.
 * Tokens listed here appear in the Trending banner and get a 🔥 badge
 * in the Screener pair table and Live Feed.
 */

export interface TrendingDef {
  symbol: string;
  name: string;
  /** Collection segment as it appears inside pool_name (before the first $) */
  collection: string;
}

export const TRENDING_TOKENS: TrendingDef[] = [
  { symbol: "$MOON", name: "MoonLauncher", collection: "Token$Unit$MOON$" },
  { symbol: "$BENE", name: "Benefactor", collection: "Token$Unit$BENE$" },
  { symbol: "$GDOG", name: "GalaDog", collection: "Token$Unit$GDOG$" },
];

/** Set of collection strings for fast lookup */
export const TRENDING_COLLECTIONS = new Set(
  TRENDING_TOKENS.map((t) => t.collection),
);

/**
 * Check whether a pool_name contains any trending token collection.
 * pool_name segments use `$` as separator, e.g. "Token$Unit$MOON$none$none/…"
 */
export function isPoolTrending(poolName: string): boolean {
  for (const col of TRENDING_COLLECTIONS) {
    if (poolName.includes(col)) return true;
  }
  return false;
}

/**
 * Check whether a token name (e.g. "MOON", "$MOON") matches a trending token.
 * Compares against both the symbol (with and without $) and the name.
 */
export function isTokenNameTrending(tokenName: string | null | undefined): boolean {
  if (!tokenName) return false;
  const cleaned = tokenName.replace(/^\$/, "").toUpperCase();
  for (const t of TRENDING_TOKENS) {
    const sym = t.symbol.replace(/^\$/, "").toUpperCase();
    if (cleaned === sym || cleaned === t.name.toUpperCase()) return true;
  }
  return false;
}
