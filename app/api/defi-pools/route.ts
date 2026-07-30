import { getServices } from "@/blockchain";
import { apiError } from "@/lib/api-error";
import { getOrSet } from "@/lib/indexer/cache";

export async function GET() {
  try {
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
