import { z } from "zod";

/**
 * NFT collection detail + sales tape (Stage B) — wire schemas and display
 * derivations for app/nft/[contract]. DOM-free and node-testable, same
 * contract as lib/nft/leaderboard: defensive parses that DROP malformed rows
 * rather than shipping them, and display rules that never dress a number up
 * beyond what the backend proved.
 *
 * Upstream shapes are the camelCase DTOs of ExplorerService
 * (nftMarketCollection / nftMarketTape) — unlike the leaderboard's flattened
 * snake_case rows, these are consumed as served.
 */

const numeric = z.union([z.number(), z.string()]).nullable().optional();

function toNumeric(v: number | string | null | undefined): number | null {
  if (v == null) return null;
  const n = typeof v === "string" ? Number(v) : v;
  return Number.isFinite(n) ? n : null;
}

/* ── Detail payload ───────────────────────────────────────────────────── */

export const collectionWindowSchema = z
  .object({
    windowSec: z.number(),
    saleCount: z.number().nullable().optional(),
    volumeNative: numeric,
    ammCount: z.number().nullable().optional(),
    ammVolumeNative: numeric,
    uniqueBuyers: z.number().nullable().optional(),
    uniqueSellers: z.number().nullable().optional(),
    medianNative: numeric,
    floorNative: numeric,
    floorSource: z.string().nullable().optional(),
    holders: z.number().nullable().optional(),
    top10Share: numeric,
    washScore: numeric,
    washReasons: z.array(z.string()).nullable().optional(),
    computedTs: z.number().nullable().optional(),
  })
  .passthrough();
export type CollectionWindow = z.infer<typeof collectionWindowSchema>;

export const collectionDetailSchema = z
  .object({
    contract: z.string(),
    name: z.string().nullable().optional(),
    symbol: z.string().nullable().optional(),
    standard: z.string().nullable().optional(),
    holderCount: z.number().nullable().optional(),
    lifetimeSales: z.number().nullable().optional(),
    firstSaleTs: z.number().nullable().optional(),
    lastActivityTs: z.number().nullable().optional(),
    coverImage: z.string().nullable().optional(),
    venues: z.array(z.object({ venue: z.string(), count: z.number() }).passthrough()).default([]),
    windows: z.array(collectionWindowSchema).default([]),
  })
  .passthrough();
export type CollectionDetail = z.infer<typeof collectionDetailSchema>;

/** Null on malformed payloads — the page then renders its honest error state. */
export function parseCollectionDetail(payload: unknown): CollectionDetail | null {
  const parsed = collectionDetailSchema.safeParse(payload);
  return parsed.success ? parsed.data : null;
}

/* ── Sales tape ───────────────────────────────────────────────────────── */

export const saleRowSchema = z
  .object({
    txHash: z.string(),
    logIndex: z.number(),
    fillIndex: z.number().nullable().optional(),
    blockNumber: z.number(),
    ts: z.number(),
    tokenId: z.string().nullable().optional(),
    standard: z.string().nullable().optional(),
    amount: numeric,
    buyer: z.string().nullable().optional(),
    seller: z.string().nullable().optional(),
    venue: z.string().nullable().optional(),
    kind: z.string().nullable().optional(),
    priceNative: numeric,
    image: z.string().nullable().optional(),
  })
  .passthrough();
export type SaleRow = z.infer<typeof saleRowSchema>;

export interface TapePage {
  items: SaleRow[];
  nextCursor: string | null;
  /** Rows the defensive parse dropped — disclosed, never silently hidden. */
  dropped: number;
}

/** Malformed rows are dropped AND counted, so the tape can say so. */
export function parseTapePage(payload: unknown): TapePage {
  const obj = payload as { items?: unknown[]; nextCursor?: unknown } | null;
  const candidates = Array.isArray(obj?.items) ? obj.items : [];
  const items: SaleRow[] = [];
  let dropped = 0;
  for (const item of candidates) {
    const parsed = saleRowSchema.safeParse(item);
    if (parsed.success) items.push(parsed.data);
    else dropped += 1;
  }
  return {
    items,
    nextCursor: typeof obj?.nextCursor === "string" && obj.nextCursor.length > 0 ? obj.nextCursor : null,
    dropped,
  };
}

/** Mirrors the backend's cursor guard — never send a shape it would reject. */
export const SALE_CURSOR_RE = /^\d{1,15}:\d{1,9}:\d{1,9}$/;

/* ── Windows ──────────────────────────────────────────────────────────── */

export const WINDOW_SECONDS: Record<string, number> = {
  "1h": 3_600,
  "24h": 86_400,
  "7d": 604_800,
  "30d": 2_592_000,
};

/** Pick a window's stats by its label; null when the backend has none. */
export function windowByLabel(detail: CollectionDetail, label: string): CollectionWindow | null {
  const sec = WINDOW_SECONDS[label];
  if (!sec) return null;
  return detail.windows.find((w) => w.windowSec === sec) ?? null;
}

/* ── Venue split ──────────────────────────────────────────────────────── */

export interface VenueSlice {
  label: string;
  count: number;
  share: number;
  /** True for sales our decoder could not attribute to a named venue. */
  unattributed: boolean;
}

/**
 * Venue breakdown with the honest slice: sales whose venue we could not name
 * are shown as "Unattributed", never dropped and never folded into a named
 * venue — coverage honesty is most of this page's story.
 */
export function venueSlices(venues: Array<{ venue: string; count: number }>): VenueSlice[] {
  const total = venues.reduce((s, v) => s + Math.max(0, v.count), 0);
  if (total === 0) return [];
  const named = new Map<string, number>();
  let unattributed = 0;
  for (const v of venues) {
    const key = v.venue.trim().toLowerCase();
    if (!key || key === "unknown" || key === "unattributed") unattributed += v.count;
    else named.set(key, (named.get(key) ?? 0) + v.count);
  }
  const slices: VenueSlice[] = [...named.entries()]
    .map(([key, count]) => ({
      label: VENUE_LABELS[key] ?? key.charAt(0).toUpperCase() + key.slice(1),
      count,
      share: count / total,
      unattributed: false,
    }))
    .sort((a, b) => b.count - a.count);
  if (unattributed > 0) {
    slices.push({ label: "Unattributed", count: unattributed, share: unattributed / total, unattributed: true });
  }
  return slices;
}

/** Protocol names, not marketplace brands — Seaport is what the chain shows. */
const VENUE_LABELS: Record<string, string> = {
  seaport: "Seaport",
};

export const UNATTRIBUTED_EXPLAINER =
  "Sales our decoder recognized as sales but could not attribute to a named venue contract. " +
  "Counted and shown rather than hidden — coverage you can check, not coverage we claim.";

/* ── Image safety (client-side defense in depth) ──────────────────────── */

/**
 * The backend sanitizes extracted image URLs at write time, but the client
 * re-checks before putting anything in an <img src>: https and bounded
 * data:image only. Belt AND suspenders — a poisoned row must not become
 * markup even if a write-path bug ships one.
 */
export function displayImageUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (/^https:\/\//i.test(trimmed) && trimmed.length <= 2_048) return trimmed;
  if (/^data:image\/(png|jpe?g|gif|webp|avif|svg\+xml);base64,[A-Za-z0-9+/=]+$/i.test(trimmed) && trimmed.length <= 8_192) {
    return trimmed;
  }
  return null;
}

/* ── Small display helpers ────────────────────────────────────────────── */

/** 0x1234…abcd for tape rows; empty stays empty. */
export function shortAddr(a: string | null | undefined): string | null {
  if (!a || a.length < 12) return a ?? null;
  return `${a.slice(0, 6)}…${a.slice(-4)}`;
}

/** Wash panel input from a chosen window (score + raw reason names). */
export function windowWash(w: CollectionWindow | null): { score: number; reasons: string[] } | null {
  if (!w) return null;
  const score = toNumeric(w.washScore);
  if (score == null) return null;
  return { score, reasons: (w.washReasons ?? []).filter((r) => r.trim().length > 0) };
}

export { toNumeric as toNumericValue };
