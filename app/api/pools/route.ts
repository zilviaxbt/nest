import { NextRequest } from "next/server";
import { fetchPools } from "@/lib/data/pools";
import { poolListSchema } from "@/lib/types";
import { getOrSet } from "@/lib/indexer/cache";
import { z } from "zod";

const querySchema = z.object({
  limit: z.coerce.number().min(1).max(200).optional(),
  order: z.string().optional(),
  token0: z.string().optional(),
  token1: z.string().optional(),
});

const CACHE_TTL_MS = 60 * 1000;

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = request.nextUrl;
    const q = querySchema.safeParse({
      limit: searchParams.get("limit"),
      order: searchParams.get("order"),
      token0: searchParams.get("token0"),
      token1: searchParams.get("token1"),
    });
    const params = q.success ? q.data : {};
    const order = params.order ?? "liquidity.desc";
    const cacheKey = `pools:${params.limit ?? 99}:${order}:${params.token0 ?? ""}:${params.token1 ?? ""}`;
    const pools = await getOrSet(
      cacheKey,
      () => fetchPools({ ...params, order }),
      CACHE_TTL_MS
    );
    const out = poolListSchema.safeParse(pools);
    return Response.json(out.success ? out.data : []);
  } catch (e) {
    console.error("GET /api/pools", e);
    return Response.json(
      { error: e instanceof Error ? e.message : "Server error" },
      { status: 500 }
    );
  }
}
