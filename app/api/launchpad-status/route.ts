import { NextRequest } from "next/server";
import { getServices } from "@/blockchain";
import { apiError } from "@/lib/api-error";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";

export async function GET(request: NextRequest) {
  try {
    const limited = await enforceRateLimit(request, "launchpad-status", 120);
    if (limited) return limited;

    const status = await getServices().launches.fetchLaunchpadStatus();
    return Response.json(status, {
      headers: { "Cache-Control": "public, s-maxage=300, stale-while-revalidate=600" },
    });
  } catch (e) {
    console.error("GET /api/launchpad-status", e);
    return apiError(e);
  }
}
