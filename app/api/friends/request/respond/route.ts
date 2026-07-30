import { NextRequest } from "next/server";
import { z } from "zod";

import { apiError } from "@/lib/api-error";
import { respondToFriendRequest } from "@/lib/social/store";

const bodySchema = z.object({
  address: z.string().min(1).max(200),
  requestId: z.string().uuid(),
  accept: z.boolean(),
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

    const status = await respondToFriendRequest(
      parsed.data.address,
      parsed.data.requestId,
      parsed.data.accept,
    );
    return Response.json({ status });
  } catch (e) {
    console.error("POST /api/friends/request/respond", e);
    return apiError(e, statusForError(e));
  }
}

function statusForError(e: unknown): number {
  if (!(e instanceof Error)) return 500;
  if (/not authorized|no longer|not found|invalid/i.test(e.message)) return 400;
  return 500;
}
