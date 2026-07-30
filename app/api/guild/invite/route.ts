import { NextRequest } from "next/server";
import { z } from "zod";

import { apiError } from "@/lib/api-error";
import { inviteToGuild } from "@/lib/guild/store";

const bodySchema = z.object({
  fromAddress: z.string().min(1).max(200),
  guildId: z.string().uuid(),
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

    const invite = await inviteToGuild(
      parsed.data.fromAddress,
      parsed.data.guildId,
      parsed.data.toAddress,
    );
    return Response.json({ invite }, { status: 201 });
  } catch (e) {
    console.error("POST /api/guild/invite", e);
    return apiError(e, statusForError(e));
  }
}

function statusForError(e: unknown): number {
  if (!(e instanceof Error)) return 500;
  if (/only the guild|already|leave your|not found|invalid|cannot invite|full/i.test(e.message)) {
    return 400;
  }
  return 500;
}
