import { NextRequest } from "next/server";
import { fetchPoolByPoolName } from "@/lib/data/pools";
import { decodePoolNameFromUrl } from "@/lib/utils";

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ poolName: string }> }
) {
  try {
    const { poolName } = await params;
    const decoded = decodePoolNameFromUrl(poolName);
    const pool = await fetchPoolByPoolName(decoded);
    if (!pool) {
      return Response.json({ error: "Pool not found" }, { status: 404 });
    }
    return Response.json(pool);
  } catch (e) {
    console.error("GET /api/pair/[poolName]", e);
    return Response.json(
      { error: e instanceof Error ? e.message : "Server error" },
      { status: 500 }
    );
  }
}
