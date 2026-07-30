/**
 * Curated trending slots for the banner and screener badges.
 *
 * Empty means "nothing curated" — every consumer falls back to ranking pools by
 * 24h volume, which is the current behaviour. Populate this list to override that
 * with hand-picked tokens; ordering here is the displayed rank.
 *
 * This previously held ten `{ symbol: "????", collection: "__placeholder_N__" }`
 * rows that existed only to be filtered out again, which pushed a sentinel check
 * into every call site (three different ones: `startsWith("__")` here,
 * `symbol !== "????"` in TrendingClient and TrendingBanner). An empty array
 * expresses the same state without the magic strings.
 */

export interface TrendingDef {
  symbol: string;
  name: string;
  /** Substring matched against pool_name / token id */
  collection: string;
}

export const TRENDING_TOKENS: TrendingDef[] = [];

export const TRENDING_COLLECTIONS = new Set(
  TRENDING_TOKENS.map((t) => t.collection)
);

export function isPoolTrending(poolName: string): boolean {
  for (const col of TRENDING_COLLECTIONS) {
    if (poolName.includes(col)) return true;
  }
  return false;
}

export function isTokenNameTrending(tokenName: string | null | undefined): boolean {
  if (!tokenName) return false;
  const cleaned = tokenName.replace(/^\$/, "").toUpperCase();
  for (const t of TRENDING_TOKENS) {
    const sym = t.symbol.replace(/^\$/, "").toUpperCase();
    if (cleaned === sym || cleaned === t.name.toUpperCase()) return true;
  }
  return false;
}
