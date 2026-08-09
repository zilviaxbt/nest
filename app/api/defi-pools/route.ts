import { NextRequest } from "next/server";
import { getServices } from "@/blockchain";
import { apiError } from "@/lib/api-error";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { getOrSet } from "@/lib/indexer/cache";

export async function GET(request: NextRequest) {
  try {
    const limited = await enforceRateLimit(request, "defi-pools", 120);
    if (limited) return limited;

    const pools = await getOrSet(
      "defi-pools",
      () => getServices().defi.fetchDefiPools(),
      60_000
    );
    return Response.json(pools);
  } catch (e) {
    console.error("GET /api/defi-pools", e);
    return apiError(e);
  }
}
