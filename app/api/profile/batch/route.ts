import { NextRequest } from "next/server";
import { z } from "zod";

import { apiError } from "@/lib/api-error";
import { publicCache } from "@/lib/http/cache-headers";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { refreshStaleAvatars } from "@/lib/profile/avatar-recheck";
import { getProfiles } from "@/lib/profile/store";
import type { ProfileBatchResponse } from "@/lib/profile/types";

const MAX_BATCH_ADDRESSES = 50;

const querySchema = z.object({
  // Comma-separated 0x addresses; length cap keeps the raw string sane before
  // splitting (50 × 42 chars + separators, with slack for whitespace/casing).
  addresses: z.string().min(1).max(4000),
});

/**
 * GET /api/profile/batch?addresses=a,b,c — claimed profiles for up to 50
 * wallets in one call, keyed by LOWERCASED address (unclaimed/invalid entries
 * are simply absent). Public data feeding chat/friends avatar rows; same
 * rate-limit bucket and short CDN cache as the single-profile read.
 */
export async function GET(request: NextRequest) {
  try {
    const limited = await enforceRateLimit(request, "profile-read", 240);
    if (limited) return limited;

    const parsed = querySchema.safeParse({
      addresses: request.nextUrl.searchParams.get("addresses") ?? undefined,
    });
    if (!parsed.success) {
      return Response.json({ error: "addresses is required" }, { status: 400 });
    }

    const addresses = parsed.data.addresses
      .split(",")
      .map((a) => a.trim())
      .filter(Boolean);
    if (addresses.length === 0) {
      return Response.json({ error: "addresses is required" }, { status: 400 });
    }
    if (addresses.length > MAX_BATCH_ADDRESSES) {
      return Response.json(
        { error: `At most ${MAX_BATCH_ADDRESSES} addresses per request` },
        { status: 400 },
      );
    }

    const found = await getProfiles(addresses);
    // Lazy avatar hygiene, batch-bounded: at most 5 re-checks per call so a
    // list of stale avatars cannot stack lookups; the rest heal on later reads.
    const served = await refreshStaleAvatars([...found.values()], 5);

    const profiles: ProfileBatchResponse["profiles"] = {};
    for (const profile of served) {
      profiles[profile.address.toLowerCase()] = profile;
    }
    const body: ProfileBatchResponse = { profiles };
    return Response.json(body, { headers: publicCache(10, 30) });
  } catch (e) {
    console.error("GET /api/profile/batch", e);
    return apiError(e, e instanceof Error && /invalid/i.test(e.message) ? 400 : 500);
  }
}
