import { NextRequest } from "next/server";
import { z } from "zod";

import { apiError } from "@/lib/api-error";
import { respondToInvite } from "@/lib/guild/store";

const bodySchema = z.object({
  address: z.string().min(1).max(200),
  inviteId: z.string().uuid(),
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

    const guild = await respondToInvite(parsed.data.address, parsed.data.inviteId, parsed.data.accept);
    return Response.json({ guild });
  } catch (e) {
    console.error("POST /api/guild/invite/respond", e);
    return apiError(e, statusForError(e));
  }
}

function statusForError(e: unknown): number {
  if (!(e instanceof Error)) return 500;
  if (/not authorized|no longer|leave your|not found|invalid|full/i.test(e.message)) return 400;
  return 500;
}
