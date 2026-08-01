import { NextRequest } from "next/server";
import { z } from "zod";

import { requireWalletSession } from "@/app/api/_lib/session";
import { apiError } from "@/lib/api-error";
import { respondToDmRequest } from "@/lib/chat/dm-request-store";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { readJsonBody } from "@/lib/http/read-json-body";

const bodySchema = z.object({
  peerAddress: z.string().min(1).max(200),
  accept: z.boolean(),
});

/**
 * Accept or decline a pending message request. The acting wallet comes from the
 * session; only the thread's recipient may respond. Accepting normalizes the
 * thread permanently; declining hides it and blocks the sender until the
 * recipient re-initiates or the pair befriends.
 */
export async function POST(request: NextRequest) {
  try {
    const limited = await enforceRateLimit(request, "dm-requests-write", 20, 60_000, "fail-closed");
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

    const record = await respondToDmRequest(
      session.address,
      parsed.data.peerAddress,
      parsed.data.accept,
    );
    return Response.json({ status: record.status });
  } catch (e) {
    console.error("POST /api/chat/dm/requests/respond", e);
    return apiError(e, statusForError(e));
  }
}

function statusForError(e: unknown): number {
  if (!(e instanceof Error)) return 500;
  if (/not authorized|no longer|not found|invalid|cannot/i.test(e.message)) return 400;
  return 500;
}
