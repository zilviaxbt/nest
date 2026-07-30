import { NextRequest } from "next/server";
import { getServices } from "@/blockchain";
import { apiError } from "@/lib/api-error";
import { getOrSet } from "@/lib/indexer/cache";
import { publicCache } from "@/lib/http/cache-headers";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";

export async function GET(request: NextRequest) {
  try {
    const limited = await enforceRateLimit(request, "launches", 60);
    if (limited) return limited;

    const diagnostic = request.nextUrl.searchParams.get("diagnostic") === "1";
    const launches = await getOrSet(
      "launches:list",
      () => getServices().launches.fetchLaunches(),
      20_000,
    );
    if (diagnostic) {
      return Response.json(
        {
          launches,
          meta: {
            source: "indexer",
            count: launches.length,
            note: "NOXA Fun TokenLaunched events + GeckoTerminal new pools (see LAUNCH_FACTORY_ADDRESS / LAUNCHPAD_URL).",
          },
        },
        { headers: publicCache(20, 40) },
      );
    }
    return Response.json(launches, { headers: publicCache(20, 40) });
  } catch (e) {
    console.error("GET /api/launches", e);
    return apiError(e);
  }
}
