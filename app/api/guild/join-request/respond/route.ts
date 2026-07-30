import { NextRequest } from "next/server";
import { z } from "zod";

import { apiError } from "@/lib/api-error";
import { respondToJoinRequest } from "@/lib/guild/store";

const bodySchema = z.object({
  founderAddress: z.string().min(1).max(200),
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

    const guild = await respondToJoinRequest(
      parsed.data.founderAddress,
      parsed.data.requestId,
      parsed.data.accept,
    );
    return Response.json({ guild });
  } catch (e) {
    console.error("POST /api/guild/join-request/respond", e);
    return apiError(e, statusForError(e));
  }
}

function statusForError(e: unknown): number {
  if (!(e instanceof Error)) return 500;
  if (/only the guild|no longer|not found|invalid|full|joined another/i.test(e.message)) {
    return 400;
  }
  return 500;
}
