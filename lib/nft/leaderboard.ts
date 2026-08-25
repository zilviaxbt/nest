/**
 * NFT Stage A leaderboard — pure display derivations and wire-format guards.
 * No React, no side effects; unit-tested in leaderboard.test.ts.
 *
 * The backend (parallel build) serves GET /explorer/nft/collections. Every
 * field is treated as optional on the wire — the schema is .passthrough()
 * and every accessor here degrades to null so cells land as em dashes, never
 * NaN. Two display rules are load-bearing and encoded as helpers, not JSX:
 *
 *   - floorCell: a floor NEVER renders without its source. A floor value
 *     whose floor_source is missing or unrecognized is displayed as absent.
 *   - washChip: the flag exists only at wash_score >= 0.5, and it speaks as
 *     an explanation (detector names → one human sentence), not an accusation.
 */

import { z } from "zod";
import { toFiniteNumber } from "@/lib/format";

/* ── Query vocabulary ─────────────────────────────────────────────────── */

export const NFT_WINDOWS = ["1h", "24h", "7d", "30d"] as const;
export type NftWindow = (typeof NFT_WINDOWS)[number];
export const DEFAULT_NFT_WINDOW: NftWindow = "24h";

/** Sortable columns — keys are the wire field names the backend sorts by. */
export const NFT_SORT_KEYS = [
  "unique_buyers",
  "sale_count",
  "volume_native",
  "floor_native",
  "median_native",
  "holders",
] as const;
export type NftSortKey = (typeof NFT_SORT_KEYS)[number];
/** The design's anti-wash default: distinct buyers are the hardest number to fake. */
export const DEFAULT_NFT_SORT: NftSortKey = "unique_buyers";

export type NftSortDir = "asc" | "desc";

export interface LeaderboardQuery {
  window?: NftWindow;
  sort?: NftSortKey;
  dir?: NftSortDir;
  limit?: number;
  offset?: number;
  /** Long tail: include collections under the backend's 25-sale floor. */
  all?: boolean;
}

/**
 * Deterministic query string shared by the client (→ BFF) and the BFF
 * (→ backend). `all` is present only when true, so cache keys and CDN keys
 * stay identical for the default view.
 */
export function buildLeaderboardQuery(q: LeaderboardQuery = {}): string {
  const sp = new URLSearchParams();
  sp.set("window", q.window ?? DEFAULT_NFT_WINDOW);
  sp.set("sort", q.sort ?? DEFAULT_NFT_SORT);
  sp.set("dir", q.dir ?? "desc");
  sp.set("limit", String(q.limit ?? 100));
  sp.set("offset", String(q.offset ?? 0));
  if (q.all) sp.set("all", "1");
  return sp.toString();
}

/* ── Wire schema — defensive by construction ──────────────────────────── */

/** Numbers may arrive as JSON numbers or as decimal strings; both pass. */
const numericField = z.union([z.number(), z.string()]).nullish();

export const nftCollectionRowSchema = z
  .object({
    contract: z.string().min(1),
    name: z.string().nullish(),
    symbol: z.string().nullish(),
    standard: z.string().nullish(),
    imageUrl: z.string().nullish(),
    floor_native: numericField,
    /** 'listing' | 'last_sale' on a healthy backend; guarded in floorCell. */
    floor_source: z.string().nullish(),
    sale_count: numericField,
    amm_swap_count: numericField,
    unique_buyers: numericField,
    unique_sellers: numericField,
    median_native: numericField,
    mean_native: numericField,
    volume_native: numericField,
    amm_volume_native: numericField,
    holders: numericField,
    top10_share: numericField,
    wash_score: numericField,
    wash_reasons: z.array(z.string()).nullish(),
  })
  .passthrough();

export type NftCollectionRow = z.infer<typeof nftCollectionRowSchema>;

/**
 * The shape the backend ACTUALLY ships (discovered at go-live 2026-08-22):
 * camelCase, with the per-window stats NESTED under `window`. The halves were
 * built in parallel to different wire contracts, and because every field here
 * is optional the mismatch parsed "successfully" as a row of em dashes.
 * flattenWireRow maps that reality onto the flat snake_case row the UI reads;
 * already-flat rows pass through untouched, so both contracts work.
 */
const CAMEL_TO_SNAKE: ReadonlyArray<[string, string]> = [
  ["saleCount", "sale_count"],
  ["ammCount", "amm_swap_count"],
  ["uniqueBuyers", "unique_buyers"],
  ["uniqueSellers", "unique_sellers"],
  ["medianNative", "median_native"],
  ["meanNative", "mean_native"],
  ["volumeNative", "volume_native"],
  ["ammVolumeNative", "amm_volume_native"],
  ["floorNative", "floor_native"],
  ["floorSource", "floor_source"],
  ["holders", "holders"],
  ["top10Share", "top10_share"],
  ["washScore", "wash_score"],
  ["washReasons", "wash_reasons"],
];

function flattenWireRow(item: unknown): unknown {
  if (!item || typeof item !== "object") return item;
  const obj = item as Record<string, unknown>;
  const win = obj.window;
  const out: Record<string, unknown> = { ...obj };
  const source = win && typeof win === "object" ? (win as Record<string, unknown>) : obj;
  for (const [camel, snake] of CAMEL_TO_SNAKE) {
    if (out[snake] === undefined && source[camel] !== undefined) {
      out[snake] = source[camel];
    }
  }
  // Lifetime holder count rides at the top level as holderCount.
  if (out.holders === undefined && obj.holderCount !== undefined) {
    out.holders = obj.holderCount;
  }
  // Collection cover (image job) rides as coverImage → the row's imageUrl.
  if (out.imageUrl === undefined && obj.coverImage !== undefined) {
    out.imageUrl = obj.coverImage;
  }
  return out;
}

/**
 * Accepts whatever envelope the backend settles on — a bare array or an
 * object keyed rows/items/collections/data — and keeps only rows that carry
 * at least a contract. Malformed rows are dropped, not fatal. Each row is
 * flattened from the backend's nested camelCase reality first (see above).
 */
/** Chain-wide coverage counters (stats-job meta; absent until the first full pass). */
export interface NftCoverage {
  salesIndexed: number;
  venueAttributed: number;
  computedTs: number | null;
}

/** Coverage from the same payload; null renders NO line, never a guess. */
export function parseCoverage(payload: unknown): NftCoverage | null {
  const c = (payload as { coverage?: unknown } | null)?.coverage as
    | { salesIndexed?: unknown; venueAttributed?: unknown; computedTs?: unknown }
    | null
    | undefined;
  if (!c || typeof c !== "object") return null;
  const salesIndexed = typeof c.salesIndexed === "number" && Number.isFinite(c.salesIndexed) ? c.salesIndexed : null;
  const venueAttributed =
    typeof c.venueAttributed === "number" && Number.isFinite(c.venueAttributed) ? c.venueAttributed : null;
  if (salesIndexed == null || venueAttributed == null || venueAttributed > salesIndexed) return null;
  return {
    salesIndexed,
    venueAttributed,
    computedTs: typeof c.computedTs === "number" ? c.computedTs : null,
  };
}

export function parseLeaderboardPayload(payload: unknown): NftCollectionRow[] {
  let candidates: unknown[] | null = null;
  if (Array.isArray(payload)) {
    candidates = payload;
  } else if (payload && typeof payload === "object") {
    const obj = payload as Record<string, unknown>;
    for (const key of ["rows", "items", "collections", "data"]) {
      if (Array.isArray(obj[key])) {
        candidates = obj[key] as unknown[];
        break;
      }
    }
  }
  if (!candidates) return [];
  const rows: NftCollectionRow[] = [];
  for (const item of candidates) {
    const parsed = nftCollectionRowSchema.safeParse(flattenWireRow(item));
    if (parsed.success) rows.push(parsed.data);
  }
  return rows;
}

/* ── Cell derivations ─────────────────────────────────────────────────── */

export type FloorSource = "listing" | "last_sale";

export interface FloorCell {
  value: number;
  source: FloorSource;
}

/**
 * The floor rule: a floor without a recognized source does not render.
 * Returns null for missing/non-finite values AND for missing/unknown sources.
 */
export function floorCell(
  row: Pick<NftCollectionRow, "floor_native" | "floor_source">,
): FloorCell | null {
  const value = toNumeric(row.floor_native);
  if (value == null) return null;
  if (row.floor_source === "listing" || row.floor_source === "last_sale") {
    return { value, source: row.floor_source };
  }
  return null;
}

/** Glyph + hover title per source — the dot is the provenance voice. */
export function floorSourceMeta(source: FloorSource): {
  glyph: "solid" | "hollow";
  title: string;
} {
  return source === "listing"
    ? { glyph: "solid", title: "Floor from live listings" }
    : { glyph: "hollow", title: "Lowest recent sale — no listings read" };
}

/** Wash flag threshold — below this the column stays silent. */
export const WASH_SCORE_THRESHOLD = 0.5;

/**
 * Detector names → one-sentence human explanations. Written as descriptions
 * of what the detector saw, not verdicts about the collection.
 */
const WASH_EXPLANATIONS: Record<string, string> = {
  "self-trade": "Some sales have the same wallet on both sides.",
  "self-trades": "Some sales have the same wallet on both sides.",
  "round-trip": "Tokens bounce between the same small set of wallets and come back.",
  "round-trips": "Tokens bounce between the same small set of wallets and come back.",
  "off-tape": "Some sale prices sit far away from the collection's own trading tape.",
  "off-tape-price": "Some sale prices sit far away from the collection's own trading tape.",
  "off-tape-prices": "Some sale prices sit far away from the collection's own trading tape.",
  "provenance-cycle": "Ownership history loops through a repeating cycle of wallets.",
  "provenance-cycles": "Ownership history loops through a repeating cycle of wallets.",
};

/** Human sentence for a detector name; unknown detectors still get a line. */
export function washReasonExplanation(name: string): string {
  const key = name.trim().toLowerCase().replace(/[\s_]+/g, "-");
  return WASH_EXPLANATIONS[key] ?? `Flagged by the ${name.trim()} detector.`;
}

export interface WashChip {
  score: number;
  reasons: Array<{ name: string; explanation: string }>;
}

/**
 * The flag only exists at wash_score >= 0.5. Reasons list the fired
 * detectors with explanations; an empty list is legal (score without names).
 */
export function washChip(
  row: Pick<NftCollectionRow, "wash_score" | "wash_reasons">,
): WashChip | null {
  const score = toNumeric(row.wash_score);
  if (score == null || score < WASH_SCORE_THRESHOLD) return null;
  const reasons = (row.wash_reasons ?? [])
    .filter((name): name is string => typeof name === "string" && name.trim().length > 0)
    .map((name) => ({ name: name.trim(), explanation: washReasonExplanation(name) }));
  return { score, reasons };
}

export interface AmmChip {
  volume: number;
  swaps: number | null;
}

/** The small AMM chip beside volume — only when AMM volume is actually > 0. */
export function ammChip(
  row: Pick<NftCollectionRow, "amm_volume_native" | "amm_swap_count">,
): AmmChip | null {
  const volume = toNumeric(row.amm_volume_native);
  if (volume == null || volume <= 0) return null;
  return { volume, swaps: toNumeric(row.amm_swap_count) };
}

/* ── Identity ─────────────────────────────────────────────────────────── */

/** Display label: name, else symbol, else the shortened contract. */
export function collectionLabel(
  row: Pick<NftCollectionRow, "name" | "symbol" | "contract">,
): string {
  return row.name?.trim() || row.symbol?.trim() || shortContract(row.contract);
}

export function shortContract(contract: string): string {
  if (contract.length <= 12) return contract;
  return `${contract.slice(0, 6)}…${contract.slice(-4)}`;
}

/** Normalized standard chip text ("ERC-721" / "ERC-1155"), null when absent. */
export function standardChip(standard: string | null | undefined): string | null {
  const raw = standard?.trim();
  if (!raw) return null;
  const compact = raw.toLowerCase().replace(/[\s_-]+/g, "");
  if (compact === "erc721" || compact === "721") return "ERC-721";
  if (compact === "erc1155" || compact === "1155") return "ERC-1155";
  return raw.toUpperCase().slice(0, 12);
}

/* ── Number formatting (null → caller renders the muted em dash) ──────── */

function toNumeric(v: NftCollectionRow["floor_native"]): number | null {
  if (typeof v !== "number" && typeof v !== "string") return null;
  return toFiniteNumber(v);
}

/** Counts (sales, buyers, holders): grouped under 1k, K/M/B above. */
export function formatCount(v: number | string | null | undefined): string | null {
  const n = toNumeric(v);
  if (n == null) return null;
  const abs = Math.abs(n);
  if (abs >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (abs >= 10_000) return `${(n / 1e3).toFixed(1)}K`;
  return Math.round(n).toLocaleString("en-US");
}

/**
 * Native amounts (floor, median, volume): sub-milli collapses to "<0.001",
 * small values keep 3 decimals, mid keep 2, large go K/M/B. The unit lives
 * in the column header, not the cell.
 */
export function formatNativeAmount(v: number | string | null | undefined): string | null {
  const n = toNumeric(v);
  if (n == null) return null;
  if (n === 0) return "0";
  const abs = Math.abs(n);
  if (abs < 0.001) return "<0.001";
  if (abs < 1) return n.toFixed(3);
  if (abs < 1_000) return n.toLocaleString("en-US", { maximumFractionDigits: 2 });
  if (abs < 1e6) return `${(n / 1e3).toFixed(2)}K`;
  if (abs < 1e9) return `${(n / 1e6).toFixed(2)}M`;
  return `${(n / 1e9).toFixed(2)}B`;
}

/**
 * top10_share may arrive as a 0..1 fraction or an already-scaled percent;
 * values <= 1 are read as fractions. Rendered "62%" (one decimal under 10%).
 */
export function formatShare(v: number | string | null | undefined): string | null {
  const n = toNumeric(v);
  if (n == null || n < 0) return null;
  const pct = n <= 1 ? n * 100 : n;
  if (pct > 100) return "100%";
  return pct >= 10 ? `${Math.round(pct)}%` : `${pct.toFixed(1)}%`;
}
