import { NextRequest } from "next/server";
import { z } from "zod";

import { requireModeratorWalletSession } from "@/app/api/_lib/session";
import { apiError } from "@/lib/api-error";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { readJsonBody } from "@/lib/http/read-json-body";
import { isProtectedModerator } from "@/lib/moderation/auth";
import {
  banAddress,
  clearRestriction,
  listRestrictions,
  muteAddress,
} from "@/lib/moderation/store";

const mutateSchema = z.object({
  targetAddress: z.string().min(1).max(200),
  kind: z.enum(["mute", "ban"]).optional(),
  reason: z.string().max(200).optional().nullable(),
});

function statusForError(e: unknown): number {
  if (!(e instanceof Error)) return 500;
  if (/not authorized|session expired|banned from Nest/i.test(e.message)) return 403;
  if (/invalid|cannot|already/i.test(e.message)) return 400;
  return 500;
}

/** List active mutes/bans (moderators only). */
export async function GET(request: NextRequest) {
  try {
    const limited = await enforceRateLimit(request, "mod-list", 60);
    if (limited) return limited;

    await requireModeratorWalletSession(request);
    const restrictions = listRestrictions();
    return Response.json(
      { restrictions },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (e) {
    console.error("GET /api/moderation/restrictions", e);
    return apiError(e, statusForError(e));
  }
}

/** Mute (chat post block) or ban (platform-wide block). */
export async function POST(request: NextRequest) {
  try {
    const limited = await enforceRateLimit(request, "mod-set", 30, 60_000, "fail-closed");
    if (limited) return limited;

    const moderator = await requireModeratorWalletSession(request);

    const body = await readJsonBody(request);
    if (!body.ok) return body.response;

    const parsed = mutateSchema.safeParse(body.data);
    if (!parsed.success) {
      return Response.json(
        { error: "Invalid parameters", details: parsed.error.flatten() },
        { status: 400 },
      );
    }

    const { targetAddress, kind, reason } = parsed.data;
    if (kind !== "mute" && kind !== "ban") {
      return Response.json({ error: "kind is required (mute or ban)" }, { status: 400 });
    }

    if (isProtectedModerator(targetAddress)) {
      throw new Error("Cannot mute or ban the admin wallet");
    }

    const restriction =
      kind === "ban"
        ? await banAddress({ targetAddress, createdBy: moderator, reason })
        : await muteAddress({ targetAddress, createdBy: moderator, reason });

    return Response.json({ restriction }, { status: 201 });
  } catch (e) {
    console.error("POST /api/moderation/restrictions", e);
    return apiError(e, statusForError(e));
  }
}

/** Revoke mute or ban. */
export async function DELETE(request: NextRequest) {
  try {
    const limited = await enforceRateLimit(request, "mod-clear", 30, 60_000, "fail-closed");
    if (limited) return limited;

    await requireModeratorWalletSession(request);

    const body = await readJsonBody(request);
    if (!body.ok) return body.response;

    const parsed = mutateSchema.safeParse(body.data);
    if (!parsed.success) {
      return Response.json(
        { error: "Invalid parameters", details: parsed.error.flatten() },
        { status: 400 },
      );
    }

    const cleared = await clearRestriction(parsed.data.targetAddress);
    if (!cleared) {
      return Response.json({ error: "No restriction found for that address" }, { status: 404 });
    }
    return Response.json({ ok: true });
  } catch (e) {
    console.error("DELETE /api/moderation/restrictions", e);
    return apiError(e, statusForError(e));
  }
}
