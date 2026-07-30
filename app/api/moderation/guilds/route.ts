import { NextRequest } from "next/server";
import { z } from "zod";

import { apiError } from "@/lib/api-error";
import { getClientIp } from "@/lib/http/client-ip";
import { requireModeratorSession } from "@/lib/moderation/require-moderator";
import { listGuilds, searchGuilds } from "@/lib/guild/store";
import { rateLimit } from "@/lib/rate-limit";

const querySchema = z.object({
  moderatorAddress: z.string().min(1).max(200),
  sessionToken: z.string().min(32).max(128),
  q: z.string().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional().default(200),
});

/**
 * Moderator directory of guilds (for viewing any guild chat).
 */
export async function GET(request: NextRequest) {
  try {
    const ip = getClientIp(request);
    if (!(await rateLimit(`mod-guilds:ip:${ip}`, 60, 60_000))) {
      return apiError(new Error("Too many requests"), 429);
    }

    const { searchParams } = request.nextUrl;
    const parsed = querySchema.safeParse({
      moderatorAddress: searchParams.get("moderatorAddress") ?? "",
      sessionToken: searchParams.get("sessionToken") ?? "",
      q: searchParams.get("q") ?? undefined,
      limit: searchParams.get("limit") ?? undefined,
    });
    if (!parsed.success) {
      return Response.json({ error: "Invalid parameters" }, { status: 400 });
    }

    await requireModeratorSession(parsed.data.moderatorAddress, parsed.data.sessionToken);

    const q = parsed.data.q?.trim() ?? "";
    const guilds = q
      ? searchGuilds(q, parsed.data.limit)
      : listGuilds(parsed.data.limit);

    return Response.json(
      { guilds },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (e) {
    console.error("GET /api/moderation/guilds", e);
    return apiError(
      e,
      e instanceof Error && /not authorized|session expired/i.test(e.message)
        ? 403
        : e instanceof Error && /invalid/i.test(e.message)
          ? 400
          : 500,
    );
  }
}
