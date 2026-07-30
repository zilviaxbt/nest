import { NextRequest } from "next/server";
import { z } from "zod";
import { apiError } from "@/lib/api-error";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { getOrSet } from "@/lib/indexer/cache";
import { fetchNews } from "@/lib/news/feeds";

const querySchema = z.object({
  limit: z.coerce.number().int().min(1).max(60).optional().default(40),
});

export async function GET(request: NextRequest) {
  try {
    const limited = await enforceRateLimit(request, "news", 30);
    if (limited) return limited;

    const { searchParams } = request.nextUrl;
    const parsed = querySchema.safeParse({
      limit: searchParams.get("limit") ?? undefined,
    });
    const limit = parsed.success ? parsed.data.limit : 40;

    // News moves slowly relative to on-chain data — cache for 5 minutes.
    const items = await getOrSet(`news:${limit}`, () => fetchNews(limit), 5 * 60_000);
    return Response.json(items);
  } catch (e) {
    console.error("GET /api/news", e);
    return apiError(e);
  }
}
