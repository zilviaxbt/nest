import { NextRequest } from "next/server";
import { z } from "zod";

import { requireModeratorWalletSession } from "@/app/api/_lib/session";
import { apiError } from "@/lib/api-error";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { listGuilds, searchGuilds } from "@/lib/guild/store";

const querySchema = z.object({
  q: z.string().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional().default(200),
});

/**
 * Moderator directory of guilds (for viewing any guild chat).
 */
export async function GET(request: NextRequest) {
  try {
    const limited = await enforceRateLimit(request, "mod-guilds", 60);
    if (limited) return limited;

    const { searchParams } = request.nextUrl;
    const parsed = querySchema.safeParse({
      q: searchParams.get("q") ?? undefined,
      limit: searchParams.get("limit") ?? undefined,
    });
    if (!parsed.success) {
      return Response.json({ error: "Invalid parameters" }, { status: 400 });
    }

    await requireModeratorWalletSession(request);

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
