import { NextRequest } from "next/server";
import { z } from "zod";
import { fetchPools } from "@/lib/data/pools";
import { fetchAssetById } from "@/lib/data/tokens";

const querySchema = z.object({
  q: z.string().min(1).max(200),
});

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = request.nextUrl;
    const parsed = querySchema.safeParse({ q: searchParams.get("q") ?? "" });
    if (!parsed.success || !parsed.data.q.trim()) {
      return Response.json({ pools: [], tokens: [] });
    }
    const q = parsed.data.q.trim();
    const [pools, token] = await Promise.all([
      fetchPools({ limit: 20 }),
      fetchAssetById(q).catch(() => null),
    ]);
    const matchingPools = pools.filter(
      (p) =>
        p.pool_name?.toLowerCase().includes(q.toLowerCase()) ||
        p.token0?.toLowerCase().includes(q.toLowerCase()) ||
        p.token1?.toLowerCase().includes(q.toLowerCase())
    );
    return Response.json({
      pools: matchingPools.slice(0, 10),
      token: token ?? undefined,
    });
  } catch (e) {
    console.error("GET /api/search", e);
    return Response.json(
      { error: e instanceof Error ? e.message : "Server error" },
      { status: 500 }
    );
  }
}
