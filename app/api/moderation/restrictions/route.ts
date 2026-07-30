import { NextRequest } from "next/server";
import { z } from "zod";

import { apiError } from "@/lib/api-error";
import { getClientIp } from "@/lib/http/client-ip";
import { isProtectedModerator } from "@/lib/moderation/auth";
import { requireModeratorSession } from "@/lib/moderation/require-moderator";
import {
  banAddress,
  clearRestriction,
  listRestrictions,
  muteAddress,
} from "@/lib/moderation/store";
import { rateLimit } from "@/lib/rate-limit";

const listSchema = z.object({
  moderatorAddress: z.string().min(1).max(200),
  sessionToken: z.string().min(32).max(128),
});

const mutateSchema = z.object({
  moderatorAddress: z.string().min(1).max(200),
  sessionToken: z.string().min(32).max(128),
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
    const ip = getClientIp(request);
    if (!(await rateLimit(`mod-list:ip:${ip}`, 60, 60_000))) {
      return apiError(new Error("Too many requests"), 429);
    }

    const { searchParams } = request.nextUrl;
    const parsed = listSchema.safeParse({
      moderatorAddress: searchParams.get("moderatorAddress") ?? "",
      sessionToken: searchParams.get("sessionToken") ?? "",
    });
    if (!parsed.success) {
      return Response.json({ error: "Invalid parameters" }, { status: 400 });
    }

    await requireModeratorSession(parsed.data.moderatorAddress, parsed.data.sessionToken);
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
    const ip = getClientIp(request);
    if (!(await rateLimit(`mod-set:ip:${ip}`, 30, 60_000, { onRedisFailure: "fail-closed" }))) {
      return apiError(new Error("Too many requests"), 429);
    }

    const parsed = mutateSchema.safeParse(await request.json());
    if (!parsed.success) {
      return Response.json(
        { error: "Invalid parameters", details: parsed.error.flatten() },
        { status: 400 },
      );
    }

    const { moderatorAddress, sessionToken, targetAddress, kind, reason } = parsed.data;
    if (kind !== "mute" && kind !== "ban") {
      return Response.json({ error: "kind is required (mute or ban)" }, { status: 400 });
    }

    const moderator = await requireModeratorSession(moderatorAddress, sessionToken);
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
    const ip = getClientIp(request);
    if (!(await rateLimit(`mod-clear:ip:${ip}`, 30, 60_000, { onRedisFailure: "fail-closed" }))) {
      return apiError(new Error("Too many requests"), 429);
    }

    const parsed = mutateSchema.safeParse(await request.json());
    if (!parsed.success) {
      return Response.json(
        { error: "Invalid parameters", details: parsed.error.flatten() },
        { status: 400 },
      );
    }

    await requireModeratorSession(parsed.data.moderatorAddress, parsed.data.sessionToken);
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
