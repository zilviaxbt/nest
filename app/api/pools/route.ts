import { NextRequest } from "next/server";
import { z } from "zod";
import { getServices } from "@/blockchain";
import { apiError } from "@/lib/api-error";
import { publicCache } from "@/lib/http/cache-headers";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { getOrSet } from "@/lib/indexer/cache";

const querySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).optional().default(100),
  order: z.string().optional(),
  token0: z.string().optional(),
  token1: z.string().optional(),
  view: z.enum(["pools", "rollup"]).optional().default("rollup"),
});

export async function GET(request: NextRequest) {
  try {
    const limited = await enforceRateLimit(request, "pools", 120);
    if (limited) return limited;

    const { searchParams } = request.nextUrl;
    const parsed = querySchema.safeParse({
      limit: searchParams.get("limit") ?? undefined,
      order: searchParams.get("order") ?? undefined,
      token0: searchParams.get("token0") ?? undefined,
      token1: searchParams.get("token1") ?? undefined,
      view: searchParams.get("view") ?? undefined,
    });
    // Token-scoped lookups must never use rollup (one-row-per-token screener).
    const hasTokenFilter = Boolean(
      parsed.success && (parsed.data.token0 || parsed.data.token1),
    );
    const view = hasTokenFilter
      ? ("pools" as const)
      : parsed.success
        ? parsed.data.view
        : ("rollup" as const);
    const opts = parsed.success
      ? { ...parsed.data, view, rollup: view === "rollup" }
      : { limit: 100, order: undefined, token0: undefined, token1: undefined, view, rollup: view === "rollup" };

    const key = `pools:${opts.view}:${opts.limit}:${opts.order ?? ""}:${opts.token0 ?? ""}:${opts.token1 ?? ""}`;
    const pools = await getOrSet(
      key,
      () => getServices().pools.fetchPools(opts),
      20_000
    );
    return Response.json(pools, { headers: publicCache(20, 40) });
  } catch (e) {
    console.error("GET /api/pools", e);
    return apiError(e);
  }
}
