import { NextRequest } from "next/server";
import { getServices } from "@/blockchain";
import { apiError } from "@/lib/api-error";
import { getOrSet } from "@/lib/indexer/cache";
import { decodePoolNameFromUrl } from "@/lib/utils";

export async function GET(
  _request: NextRequest,
  context: { params: Promise<{ poolName: string }> }
) {
  try {
    const { poolName } = await context.params;
    const decoded = decodePoolNameFromUrl(poolName);
    const live = _request.nextUrl.searchParams.get("live") === "1";
    const pool = live
      ? await getServices().pools.fetchPoolById(decoded)
      : await getOrSet(
          `pair:${decoded}`,
          () => getServices().pools.fetchPoolById(decoded),
          30_000,
        );
    if (!pool) {
      return Response.json({ error: "Pool not found" }, { status: 404 });
    }
    return Response.json(pool, {
      headers: { "Cache-Control": "public, s-maxage=30, stale-while-revalidate=60" },
    });
  } catch (e) {
    console.error("GET /api/pair/[poolName]", e);
    return apiError(e);
  }
}
