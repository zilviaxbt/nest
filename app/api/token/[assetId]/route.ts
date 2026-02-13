import { NextRequest } from "next/server";
import { fetchAssetById } from "@/lib/data/tokens";
import { fetchPools } from "@/lib/data/pools";

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ assetId: string }> }
) {
  try {
    const { assetId } = await params;
    const decoded = decodeURIComponent(assetId);
    const token = await fetchAssetById(decoded);
    if (!token) {
      return Response.json({ error: "Token not found" }, { status: 404 });
    }
    const poolsAsBase = await fetchPools({ limit: 50 });
    const poolsWithToken = poolsAsBase.filter(
      (p) =>
        p.token0 === decoded ||
        p.token1 === decoded ||
        (p.pool_name && (p.pool_name.startsWith(decoded) || p.pool_name.includes(decoded)))
    );
    return Response.json({
      token,
      pairs: poolsWithToken.slice(0, 20),
    });
  } catch (e) {
    console.error("GET /api/token/[assetId]", e);
    return Response.json(
      { error: e instanceof Error ? e.message : "Server error" },
      { status: 500 }
    );
  }
}
