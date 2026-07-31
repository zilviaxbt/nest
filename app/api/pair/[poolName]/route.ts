import { NextRequest } from "next/server";
import { getServices } from "@/blockchain";
import { apiError } from "@/lib/api-error";
import { privateNoStore, publicCache } from "@/lib/http/cache-headers";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { getOrSet } from "@/lib/indexer/cache";
import { decodePoolNameFromUrl } from "@/lib/utils";

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ poolName: string }> }
) {
  try {
    const live = request.nextUrl.searchParams.get("live") === "1";
    // `live=1` skips the cache and hits Nest on every request, so it gets its own
    // tighter bucket. 16 multichart panes poll this every 15s (~64 req/min).
    const limited = live
      ? await enforceRateLimit(request, "pair-live", 90)
      : await enforceRateLimit(request, "pair", 120);
    if (limited) return limited;

    const { poolName } = await context.params;
    const decoded = decodePoolNameFromUrl(poolName);
    // live must bypass every cache layer: noStore skips the adapter's Next fetch
    // cache, and the no-store response header keeps CDNs from re-introducing the
    // staleness one layer up.
    const pool = live
      ? await getServices().pools.fetchPoolById(decoded, { noStore: true })
      : await getOrSet(
          `pair:${decoded}`,
          () => getServices().pools.fetchPoolById(decoded),
          30_000,
        );
    if (!pool) {
      return Response.json({ error: "Pool not found" }, { status: 404 });
    }
    return Response.json(pool, {
      headers: live ? privateNoStore() : publicCache(30, 60),
    });
  } catch (e) {
    console.error("GET /api/pair/[poolName]", e);
    return apiError(e);
  }
}
