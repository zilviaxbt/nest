import { NextRequest } from "next/server";
import { getServices } from "@/blockchain";
import { apiError } from "@/lib/api-error";
import { get, set, getOrSet } from "@/lib/indexer/cache";

const CHANGE_TTL_MS = 30_000;
const CHANGE_TTL_NULL_MS = 10_000;

/** Sentinel for "looked up, Nest had no %24h" so we don't stampede. */
type CachedChange = number | null;

function cacheKey(id: string): string {
  return `price-change:${id.toLowerCase()}`;
}

export async function GET(request: NextRequest) {
  try {
    const idsParam = request.nextUrl.searchParams.get("ids") ?? "";
    const ids = idsParam
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (ids.length === 0) return Response.json({});

    const out: Record<string, number> = {};
    const misses: string[] = [];

    for (const id of ids) {
      const hit = get<CachedChange>(cacheKey(id));
      if (hit !== undefined) {
        if (hit != null) {
          out[id] = hit;
          out[id.toLowerCase()] = hit;
        }
        continue;
      }
      misses.push(id);
    }

    if (misses.length > 0) {
      const flightKey = `price-change-flight:${misses
        .map((id) => id.toLowerCase())
        .sort()
        .join(",")}`;
      const changes = await getOrSet(
        flightKey,
        () => getServices().tokens.getPriceChanges(misses),
        5_000,
      );

      for (const id of misses) {
        const value =
          changes[id] ?? changes[id.toLowerCase()] ?? null;
        const pct =
          typeof value === "number" && Number.isFinite(value) ? value : null;
        set(cacheKey(id), pct, pct != null ? CHANGE_TTL_MS : CHANGE_TTL_NULL_MS);
        if (pct != null) {
          out[id] = pct;
          out[id.toLowerCase()] = pct;
        }
      }
    }

    return Response.json(out, {
      headers: { "Cache-Control": "public, s-maxage=120, stale-while-revalidate=300" },
    });
  } catch (e) {
    console.error("GET /api/price-changes", e);
    return apiError(e);
  }
}
