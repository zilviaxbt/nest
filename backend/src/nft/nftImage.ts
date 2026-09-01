import { resolveTokenLogoUri } from "../utils/logoUri";

/**
 * NFT image extraction (tier 1 of the images plan): pull a DISPLAYABLE image
 * URL out of a token's metadata JSON, and nothing else. The hard rules live
 * here, in one testable module, because NFT metadata is user-submitted
 * content and every value must be treated as hostile until proven boring:
 *
 * - Scheme allowlist. An extracted image renders only as https:// (ipfs://
 *   and ar:// are rewritten to gateways; http:// is upgraded-or-dropped by
 *   the client). javascript:, file:, blob:, and anything else is discarded.
 * - data: URIs are allowed ONLY as data:image/* and only up to a small cap —
 *   fully on-chain art stays displayable, multi-megabyte blobs and
 *   data:text/html smuggling do not.
 * - `image_data` (inline SVG markup) is deliberately IGNORED in tier 1:
 *   serving raw markup safely means sanitization, which is the tier-2
 *   (self-hosted thumbnail) job noted in the plan.
 * - Metadata documents over the size cap are not parsed at all.
 */

/** Max metadata document we will download/parse (bytes). */
export const NFT_METADATA_JSON_MAX_BYTES = 262_144;
/** Max data:image URI we will store (chars) — on-chain art, not blobs. */
export const NFT_DATA_IMAGE_MAX_CHARS = 8_192;
/** Failed/imageless fetches retry after this many seconds. */
export const NFT_IMAGE_RETRY_SEC = 7 * 86_400;
/** Fetch timeout per metadata document. */
export const NFT_IMAGE_FETCH_TIMEOUT_MS = 8_000;

const AR_RE = /^ar:\/\/([A-Za-z0-9_-]{20,64})(\/.*)?$/;
const DATA_IMAGE_RE = /^data:image\/(png|jpe?g|gif|webp|avif|svg\+xml);base64,[A-Za-z0-9+/=]+$/i;

/** Rewrite a candidate image reference to a servable https URL, or reject it. */
export function safeImageUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // Bounded on-chain art first — data: URIs get their own (larger) cap.
  if (trimmed.toLowerCase().startsWith("data:")) {
    return DATA_IMAGE_RE.test(trimmed) && trimmed.length <= NFT_DATA_IMAGE_MAX_CHARS ? trimmed : null;
  }
  if (trimmed.length > 2_048) return null;
  const ar = AR_RE.exec(trimmed);
  if (ar) return `https://arweave.net/${ar[1]}${ar[2] ?? ""}`;
  // resolveTokenLogoUri handles ipfs:// → gateway and passes http(s) through;
  // every other scheme comes back null and stays null.
  return resolveTokenLogoUri(trimmed);
}

/**
 * The image field out of a parsed metadata document. Checks the common keys
 * in order; nested `properties.image` covers the OpenSea-legacy shape.
 */
export function extractImageUrl(metadata: unknown): string | null {
  if (!metadata || typeof metadata !== "object") return null;
  const m = metadata as Record<string, unknown>;
  const candidates: unknown[] = [
    m.image,
    m.image_url,
    m.imageUrl,
    (m.properties as Record<string, unknown> | undefined)?.image,
  ];
  for (const c of candidates) {
    // OpenSea-legacy nests {properties:{image:{description:"url"}}} too.
    const value = c && typeof c === "object" ? (c as Record<string, unknown>).description : c;
    const safe = safeImageUrl(value);
    if (safe) return safe;
  }
  return null;
}

/**
 * Salvage the image from a RAW tokenURI that resolveNftUris dropped for
 * length: fully on-chain collections return multi-KB data:application/json
 * URIs (metadata + SVG in one blob), which the 2KB never-persist-giant-URIs
 * rule rejects wholesale. Decoding locally keeps that rule intact — only the
 * sanitized, safeImageUrl-bounded image survives, never the URI itself.
 */
export function imageFromRawTokenUri(raw: string): string | null {
  const doc = decodeDataJsonUri(raw);
  return doc === null ? null : extractImageUrl(doc);
}

/**
 * Decode an on-chain data:application/json tokenURI locally (no network).
 * Returns the parsed document, or null when the URI is not a data-JSON or
 * fails to decode/parse within the size cap. (`unknown` already covers the
 * null — callers still null-check, and extractImageUrl treats any non-object
 * as no image.)
 */
export function decodeDataJsonUri(tokenUri: string): unknown {
  const m = /^data:application\/json(;base64)?,(.*)$/is.exec(tokenUri.trim());
  if (!m) return null;
  try {
    const body = m[1] ? Buffer.from(m[2], "base64").toString("utf8") : decodeURIComponent(m[2]);
    if (body.length > NFT_METADATA_JSON_MAX_BYTES) return null;
    return JSON.parse(stripBom(body)) as unknown;
  } catch {
    return null;
  }
}

/**
 * Metadata servers in the wild prefix a UTF-8 BOM before their JSON, and
 * JSON.parse throws on U+FEFF — 2,222 HASHRIG tokens failed image
 * extraction on exactly three bytes (2026-09-01). Strip it before parsing.
 */
export function stripBom(s: string): string {
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}
