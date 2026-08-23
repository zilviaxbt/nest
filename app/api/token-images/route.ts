import { NextRequest } from "next/server";
import { z } from "zod";
import { getServices } from "@/blockchain";
import type { TokenInfo } from "@/blockchain/types/token";
import { apiError } from "@/lib/api-error";
import { proxiedImageUrl } from "@/lib/img-proxy";
import { publicCache } from "@/lib/http/cache-headers";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { get, set, getOrSet } from "@/lib/indexer/cache";

type ImageRow = {
  image: string | null;
  price_usd: number | null;
  asset_address?: string | null;
  supply?: string | null;
  decimals?: number | null;
};

const META_TTL_WITH_IMAGE_MS = 300_000;
const META_TTL_PARTIAL_MS = 30_000;

/**
 * Every id the indexer misses costs one `provider.getToken` RPC read, so the
 * batch has to stay bounded. Must not drop below CHUNK_SIZE in
 * lib/token-image-cache.ts, which is what the UI actually sends.
 */
const MAX_IDS = 30;
const MAX_ID_LENGTH = 128;

const querySchema = z.object({
  ids: z
    .string()
    .max(MAX_IDS * (MAX_ID_LENGTH + 1))
    .transform((v) =>
      v
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    )
    .refine((ids) => ids.length <= MAX_IDS, `at most ${MAX_IDS} ids per request`)
    .refine(
      (ids) => ids.every((id) => id.length <= MAX_ID_LENGTH),
      `each id must be at most ${MAX_ID_LENGTH} characters`,
    ),
});

function toRow(info: TokenInfo): ImageRow {
  return {
    // IPFS-gateway logos re-home onto our proxy (lib/img-proxy.ts): public
    // gateways rate-limit page bursts into broken images.
    image: proxiedImageUrl(info.image ?? null),
    price_usd: info.priceUsd ?? null,
    asset_address: info.address ?? null,
    supply: info.totalSupply ?? null,
    decimals: info.decimals ?? 18,
  };
}

function cacheKey(id: string): string {
  return `token-meta:${id.toLowerCase()}`;
}

export async function GET(request: NextRequest) {
  try {
    const limited = await enforceRateLimit(request, "token-images", 60);
    if (limited) return limited;

    const parsed = querySchema.safeParse({
      ids: request.nextUrl.searchParams.get("ids") ?? "",
    });
    if (!parsed.success) {
      return Response.json(
        { error: "Invalid parameters", details: parsed.error.flatten() },
        { status: 400 },
      );
    }
    const ids = parsed.data.ids;
    if (ids.length === 0) return Response.json({});

    const out: Record<string, ImageRow> = {};
    const misses: string[] = [];

    for (const id of ids) {
      const hit = get<ImageRow | null>(cacheKey(id));
      if (hit !== undefined) {
        if (hit) out[id] = hit;
        continue;
      }
      misses.push(id);
    }

    if (misses.length > 0) {
      const flightKey = `token-meta-flight:${misses
        .map((id) => id.toLowerCase())
        .sort()
        .join(",")}`;
      // localOnly: this key only coalesces concurrent identical miss-batches in
      // this process; the per-id cache above is the real store.
      const meta = await getOrSet(
        flightKey,
        () => getServices().tokens.getTokenMetadataBatch(misses),
        5_000,
        { localOnly: true },
      );

      for (const id of misses) {
        const info = meta[id] ?? meta[id.toLowerCase()] ?? null;
        const row = info ? toRow(info) : null;
        const ttl =
          row?.image || row?.price_usd != null
            ? META_TTL_WITH_IMAGE_MS
            : META_TTL_PARTIAL_MS;
        set(cacheKey(id), row, ttl);
        if (row) out[id] = row;
      }
    }

    return Response.json(out, { headers: publicCache(60, 120) });
  } catch (e) {
    console.error("GET /api/token-images", e);
    return apiError(e);
  }
}
