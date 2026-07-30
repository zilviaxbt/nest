import { NextRequest } from "next/server";
import { z } from "zod";

import { readSessionToken, requireWalletSession } from "@/app/api/_lib/session";
import { apiError } from "@/lib/api-error";
import { getGuildStatus, searchGuilds } from "@/lib/guild/store";
import type { GuildStatusResponse } from "@/lib/guild/types";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";

const querySchema = z.object({
  address: z.string().min(1).max(200).optional(),
  q: z.string().max(100).optional(),
});

/**
 * What anyone may see about a wallet's guild: that it has one, its name and its
 * roster — all of which its guild chat already exposes. Invites and join
 * requests belong to the wallet alone and need a proven session.
 */
function toPublicStatus(status: GuildStatusResponse): GuildStatusResponse {
  return {
    ...status,
    pendingInvites: [],
    sentInvites: [],
    pendingJoinRequests: [],
    myJoinRequests: [],
  };
}

export async function GET(request: NextRequest) {
  try {
    const limited = await enforceRateLimit(request, "guild-read", 240);
    if (limited) return limited;

    const { searchParams } = request.nextUrl;
    const parsed = querySchema.safeParse({
      address: searchParams.get("address") ?? undefined,
      q: searchParams.get("q") ?? undefined,
    });
    if (!parsed.success) {
      return Response.json(
        { error: "Invalid parameters", details: parsed.error.flatten() },
        { status: 400 },
      );
    }

    const q = parsed.data.q?.trim();
    if (q) {
      return Response.json({ guilds: searchGuilds(q) });
    }

    // A session is demanded only when one is offered, so rendering the guild
    // widget on page load still costs no wallet signature.
    let viewer: `0x${string}` | null = null;
    if (readSessionToken(request)) {
      const session = await requireWalletSession(request);
      if (!session.ok) return session.response;
      viewer = session.address;
    }

    const address = parsed.data.address?.trim() || viewer;
    if (!address) {
      return Response.json({ error: "address or q is required" }, { status: 400 });
    }

    const status = await getGuildStatus(address);
    const isViewer = viewer !== null && viewer.toLowerCase() === address.toLowerCase();
    return Response.json(isViewer ? status : toPublicStatus(status), {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (e) {
    console.error("GET /api/guild", e);
    return apiError(e, e instanceof Error && /invalid/i.test(e.message) ? 400 : 500);
  }
}
