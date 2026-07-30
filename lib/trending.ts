/**
 * Curated trending slots for the banner and screener badges.
 * Populate via indexer/admin config later — empty placeholders for now.
 */

export interface TrendingDef {
  symbol: string;
  name: string;
  /** Substring matched against pool_name / token id */
  collection: string;
}

export const TRENDING_TOKENS: TrendingDef[] = [
  { symbol: "????", name: "TBD", collection: "__placeholder_1__" },
  { symbol: "????", name: "TBD", collection: "__placeholder_2__" },
  { symbol: "????", name: "TBD", collection: "__placeholder_3__" },
  { symbol: "????", name: "TBD", collection: "__placeholder_4__" },
  { symbol: "????", name: "TBD", collection: "__placeholder_5__" },
  { symbol: "????", name: "TBD", collection: "__placeholder_6__" },
  { symbol: "????", name: "TBD", collection: "__placeholder_7__" },
  { symbol: "????", name: "TBD", collection: "__placeholder_8__" },
  { symbol: "????", name: "TBD", collection: "__placeholder_9__" },
  { symbol: "????", name: "TBD", collection: "__placeholder_10__" },
];

export const TRENDING_COLLECTIONS = new Set(
  TRENDING_TOKENS.map((t) => t.collection)
);

export function isPoolTrending(poolName: string): boolean {
  for (const col of TRENDING_COLLECTIONS) {
    if (col.startsWith("__")) continue;
    if (poolName.includes(col)) return true;
  }
  return false;
}

export function isTokenNameTrending(tokenName: string | null | undefined): boolean {
  if (!tokenName) return false;
  const cleaned = tokenName.replace(/^\$/, "").toUpperCase();
  for (const t of TRENDING_TOKENS) {
    if (t.collection.startsWith("__")) continue;
    const sym = t.symbol.replace(/^\$/, "").toUpperCase();
    if (cleaned === sym || cleaned === t.name.toUpperCase()) return true;
  }
  return false;
}
