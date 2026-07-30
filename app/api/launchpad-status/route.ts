import { getServices } from "@/blockchain";
import { apiError } from "@/lib/api-error";

export async function GET() {
  try {
    const status = await getServices().launches.fetchLaunchpadStatus();
    return Response.json(status, {
      headers: { "Cache-Control": "public, s-maxage=300, stale-while-revalidate=600" },
    });
  } catch (e) {
    console.error("GET /api/launchpad-status", e);
    return apiError(e);
  }
}
