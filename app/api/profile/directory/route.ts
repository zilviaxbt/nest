import { NextRequest } from "next/server";
import { z } from "zod";

import { apiError } from "@/lib/api-error";
import { publicCache } from "@/lib/http/cache-headers";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { listProfiles } from "@/lib/profile/store";
import type { ProfileDirectoryResponse } from "@/lib/profile/types";

const MAX_PAGE_SIZE = 50;

const querySchema = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).optional().default(20),
  offset: z.coerce.number().int().min(0).max(100_000).optional().default(0),
});

/**
 * GET /api/profile/directory?limit&offset — recently-claimed profiles
 * (claimedAt desc) plus the total, for the public "who's here" listing.
 * No avatar re-check on this path: the directory is discovery, and each
 * profile's avatar heals on its own profile/batch reads — keeping the
 * listing itself a single store call.
 */
export async function GET(request: NextRequest) {
  try {
    const limited = await enforceRateLimit(request, "profile-read", 240);
    if (limited) return limited;

    const parsed = querySchema.safeParse({
      limit: request.nextUrl.searchParams.get("limit") ?? undefined,
      offset: request.nextUrl.searchParams.get("offset") ?? undefined,
    });
    if (!parsed.success) {
      return Response.json(
        { error: `limit must be 1–${MAX_PAGE_SIZE} and offset ≥ 0` },
        { status: 400 },
      );
    }

    const { items, total } = await listProfiles(parsed.data);
    const body: ProfileDirectoryResponse = { items, total };
    return Response.json(body, { headers: publicCache(10, 30) });
  } catch (e) {
    console.error("GET /api/profile/directory", e);
    return apiError(e, 500);
  }
}
