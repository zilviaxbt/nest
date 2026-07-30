import { NextRequest } from "next/server";
import { z } from "zod";
import { getServices } from "@/blockchain";
import { apiError } from "@/lib/api-error";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { getOrSet } from "@/lib/indexer/cache";
import { assertNotBanned } from "@/lib/moderation/store";
import { isPremiumBypassEnabled } from "@/lib/premium";

const querySchema = z.object({
  address: z.string().min(1).max(200),
});

export async function GET(request: NextRequest) {
  try {
    const limited = await enforceRateLimit(request, "premium-check", 30);
    if (limited) return limited;

    const { searchParams } = request.nextUrl;
    const parsed = querySchema.safeParse({
      address: searchParams.get("address") ?? "",
    });
    if (!parsed.success) {
      return Response.json(
        { error: "Invalid parameters", details: parsed.error.flatten() },
        { status: 400 }
      );
    }
    const { address } = parsed.data;
    assertNotBanned(address);
    if (isPremiumBypassEnabled()) {
      return Response.json({ isPremium: true, totalSent: 0, bypass: true });
    }
    const result = await getOrSet(
      `premium:${address.toLowerCase()}`,
      () => getServices().premium.checkPremium(address),
      5 * 60 * 1000
    );
    return Response.json(result);
  } catch (e) {
    console.error("GET /api/premium-check", e);
    return apiError(e, e instanceof Error && /banned/i.test(e.message) ? 403 : 500);
  }
}
