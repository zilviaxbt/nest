import { NextRequest } from "next/server";

import { requireWalletSession } from "@/app/api/_lib/session";
import { apiError } from "@/lib/api-error";
import { leaveGuild } from "@/lib/guild/store";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";

export async function POST(request: NextRequest) {
  try {
    const limited = await enforceRateLimit(request, "guild-write", 20, 60_000, "fail-closed");
    if (limited) return limited;

    const session = await requireWalletSession(request);
    if (!session.ok) return session.response;

    await leaveGuild(session.address);
    return Response.json({ ok: true });
  } catch (e) {
    console.error("POST /api/guild/leave", e);
    return apiError(e, e instanceof Error && /not in a guild|invalid/i.test(e.message) ? 400 : 500);
  }
}
