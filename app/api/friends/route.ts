import { NextRequest } from "next/server";

import { requireWalletSession } from "@/app/api/_lib/session";
import { apiError } from "@/lib/api-error";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { getFriendsStatus } from "@/lib/social/store";

/** A wallet's friend list and pending requests — readable only by that wallet. */
export async function GET(request: NextRequest) {
  try {
    const limited = await enforceRateLimit(request, "friends-read", 240);
    if (limited) return limited;

    const session = await requireWalletSession(request);
    if (!session.ok) return session.response;

    return Response.json(getFriendsStatus(session.address), {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (e) {
    console.error("GET /api/friends", e);
    return apiError(e, e instanceof Error && /invalid/i.test(e.message) ? 400 : 500);
  }
}
