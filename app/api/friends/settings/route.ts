import { NextRequest } from "next/server";
import { z } from "zod";

import { requireWalletSession } from "@/app/api/_lib/session";
import { apiError } from "@/lib/api-error";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { readJsonBody } from "@/lib/http/read-json-body";
import { updateUserSettings } from "@/lib/social/store";

const bodySchema = z.object({
  messagePrivacy: z.enum(["everyone", "friends_only"]),
});

export async function PUT(request: NextRequest) {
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

    const settings = await updateUserSettings(session.address, parsed.data.messagePrivacy);
    return Response.json({ settings });
  } catch (e) {
    console.error("PUT /api/friends/settings", e);
    return apiError(e, e instanceof Error && /invalid/i.test(e.message) ? 400 : 500);
  }
}
