import { NextRequest } from "next/server";
import { z } from "zod";

import { apiError } from "@/lib/api-error";
import { assertNotBanned } from "@/lib/moderation/store";
import { sendFriendRequest } from "@/lib/social/store";

const bodySchema = z.object({
  fromAddress: z.string().min(1).max(200),
  toAddress: z.string().min(1).max(200),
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

    assertNotBanned(parsed.data.fromAddress);
    const request_ = await sendFriendRequest(parsed.data.fromAddress, parsed.data.toAddress);
    return Response.json({ request: request_ }, { status: 201 });
  } catch (e) {
    console.error("POST /api/friends/request", e);
    return apiError(e, statusForError(e));
  }
}

function statusForError(e: unknown): number {
  if (!(e instanceof Error)) return 500;
  if (/banned/i.test(e.message)) return 403;
  if (/already|cannot|invalid|accept it/i.test(e.message)) return 400;
  return 500;
}
