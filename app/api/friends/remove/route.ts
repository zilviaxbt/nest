import { NextRequest } from "next/server";
import { z } from "zod";

import { apiError } from "@/lib/api-error";
import { removeFriend } from "@/lib/social/store";

const bodySchema = z.object({
  address: z.string().min(1).max(200),
  friendAddress: z.string().min(1).max(200),
});

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const parsed = bodySchema.safeParse(body);
    if (!parsed.success) {
      return Response.json(
        { error: "Invalid parameters", details: parsed.error.flatten() },
        { status: 400 },
      );
    }

    await removeFriend(parsed.data.address, parsed.data.friendAddress);
    return Response.json({ ok: true });
  } catch (e) {
    console.error("POST /api/friends/remove", e);
    return apiError(e, e instanceof Error && /not friends|invalid/i.test(e.message) ? 400 : 500);
  }
}
