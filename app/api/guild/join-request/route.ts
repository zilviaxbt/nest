import { NextRequest } from "next/server";
import { z } from "zod";

import { apiError } from "@/lib/api-error";
import { requestJoinGuild } from "@/lib/guild/store";

const bodySchema = z.object({
  address: z.string().min(1).max(200),
  guildId: z.string().uuid(),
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

    const request_ = await requestJoinGuild(parsed.data.address, parsed.data.guildId);
    return Response.json({ request: request_ }, { status: 201 });
  } catch (e) {
    console.error("POST /api/guild/join-request", e);
    return apiError(e, statusForError(e));
  }
}

function statusForError(e: unknown): number {
  if (!(e instanceof Error)) return 500;
  if (/already|leave your|not found|invalid|pending/i.test(e.message)) return 400;
  return 500;
}
