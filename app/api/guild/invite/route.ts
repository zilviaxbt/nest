import { NextRequest } from "next/server";
import { z } from "zod";

import { requireWalletSession } from "@/app/api/_lib/session";
import { apiError } from "@/lib/api-error";
import { inviteToGuild } from "@/lib/guild/store";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { readJsonBody } from "@/lib/http/read-json-body";

const bodySchema = z.object({
  guildId: z.string().uuid(),
  toAddress: z.string().min(1).max(200),
});

export async function POST(request: NextRequest) {
  try {
    const limited = await enforceRateLimit(request, "guild-write", 20, 60_000, "fail-closed");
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

    const invite = await inviteToGuild(
      session.address,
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
  if (/too many pending/i.test(e.message)) return 429;
  if (/only the guild|already|leave your|not found|invalid|cannot invite|full/i.test(e.message)) {
    return 400;
  }
  return 500;
}
