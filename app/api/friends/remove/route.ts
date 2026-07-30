import { NextRequest } from "next/server";
import { z } from "zod";

import { requireWalletSession } from "@/app/api/_lib/session";
import { apiError } from "@/lib/api-error";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { readJsonBody } from "@/lib/http/read-json-body";
import { removeFriend } from "@/lib/social/store";

const bodySchema = z.object({
  friendAddress: z.string().min(1).max(200),
});

export async function POST(request: NextRequest) {
  try {
    const limited = await enforceRateLimit(request, "friends-write", 20, 60_000, "fail-closed");
    if (limited) return limited;

    const session = await requireWalletSession(request);
    if (!session.ok) return session.response;

    const body = await readJsonBody(request);
    if (!body.ok) return body.response;

    const parsed = bodySchema.safeParse(body.data);
    if (!parsed.success) {
      return Response.json(
        { error: "Invalid parameters", details: parsed.error.flatten() },
        { status: 400 },
      );
    }

    await removeFriend(session.address, parsed.data.friendAddress);
    return Response.json({ ok: true });
  } catch (e) {
    console.error("POST /api/friends/remove", e);
    return apiError(e, e instanceof Error && /not friends|invalid/i.test(e.message) ? 400 : 500);
  }
}
