import { NextRequest } from "next/server";
import { z } from "zod";

import { apiError } from "@/lib/api-error";
import { updateUserSettings } from "@/lib/social/store";

const bodySchema = z.object({
  address: z.string().min(1).max(200),
  messagePrivacy: z.enum(["everyone", "friends_only"]),
});

export async function PUT(request: NextRequest) {
  try {
    const body = await request.json();
    const parsed = bodySchema.safeParse(body);
    if (!parsed.success) {
      return Response.json(
        { error: "Invalid parameters", details: parsed.error.flatten() },
        { status: 400 },
      );
    }

    const settings = await updateUserSettings(parsed.data.address, parsed.data.messagePrivacy);
    return Response.json({ settings });
  } catch (e) {
    console.error("PUT /api/friends/settings", e);
    return apiError(e, e instanceof Error && /invalid/i.test(e.message) ? 400 : 500);
  }
}
