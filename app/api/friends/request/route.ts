import { NextRequest } from "next/server";
import { z } from "zod";

import { requireWalletSession } from "@/app/api/_lib/session";
import { apiError } from "@/lib/api-error";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { readJsonBody } from "@/lib/http/read-json-body";
import { assertNotBanned } from "@/lib/moderation/store";
import { sendFriendRequest } from "@/lib/social/store";

const bodySchema = z.object({
  toAddress: z.string().min(1).max(200),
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

    assertNotBanned(session.address);
    const request_ = await sendFriendRequest(session.address, parsed.data.toAddress);
    return Response.json({ request: request_ }, { status: 201 });
  } catch (e) {
    console.error("POST /api/friends/request", e);
    return apiError(e, statusForError(e));
  }
}

function statusForError(e: unknown): number {
  if (!(e instanceof Error)) return 500;
  if (/too many pending/i.test(e.message)) return 429;
  if (/banned/i.test(e.message)) return 403;
  if (/already|cannot|invalid|accept it/i.test(e.message)) return 400;
  return 500;
}
