import { NextRequest } from "next/server";
import { getServices } from "@/blockchain";
import type { TokenInfo } from "@/blockchain/types/token";
import { apiError } from "@/lib/api-error";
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

function toRow(info: TokenInfo): ImageRow {
  return {
    image: info.image ?? null,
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
    const idsParam = request.nextUrl.searchParams.get("ids") ?? "";
    const ids = idsParam
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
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
      const meta = await getOrSet(
        flightKey,
        () => getServices().tokens.getTokenMetadataBatch(misses),
        5_000,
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

    return Response.json(out, {
      headers: { "Cache-Control": "public, s-maxage=60, stale-while-revalidate=120" },
    });
  } catch (e) {
    console.error("GET /api/token-images", e);
    return apiError(e);
  }
}
