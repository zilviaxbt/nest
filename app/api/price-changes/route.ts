import { NextRequest } from "next/server";
import { z } from "zod";
import { getServices } from "@/blockchain";
import { apiError } from "@/lib/api-error";
import { publicCache } from "@/lib/http/cache-headers";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { get, set, getOrSet } from "@/lib/indexer/cache";

const CHANGE_TTL_MS = 30_000;
const CHANGE_TTL_NULL_MS = 10_000;

/**
 * Misses fan out to batched Nest `/tokens/lite` reads, so the id list has to be
 * bounded. Sized for the largest single-shot caller (app/defi/DefiClient.tsx
 * sends up to 160 ids); the chunked callers stay well under it.
 */
const MAX_IDS = 200;
const MAX_ID_LENGTH = 128;

/** Sentinel for "looked up, Nest had no %24h" so we don't stampede. */
type CachedChange = number | null;

const querySchema = z.object({
  ids: z
    .string()
    .max(MAX_IDS * (MAX_ID_LENGTH + 1))
    .transform((v) =>
      v
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    )
    .refine((ids) => ids.length <= MAX_IDS, `at most ${MAX_IDS} ids per request`)
    .refine(
      (ids) => ids.every((id) => id.length <= MAX_ID_LENGTH),
      `each id must be at most ${MAX_ID_LENGTH} characters`,
    ),
});

function cacheKey(id: string): string {
  return `price-change:${id.toLowerCase()}`;
}

export async function GET(request: NextRequest) {
  try {
    const limited = await enforceRateLimit(request, "price-changes", 120);
    if (limited) return limited;

    const parsed = querySchema.safeParse({
      ids: request.nextUrl.searchParams.get("ids") ?? "",
    });
    if (!parsed.success) {
      return Response.json(
        { error: "Invalid parameters", details: parsed.error.flatten() },
        { status: 400 },
      );
    }
    const ids = parsed.data.ids;
    if (ids.length === 0) return Response.json({});

    const out: Record<string, number> = {};
    const misses: string[] = [];

    for (const id of ids) {
      const hit = get<CachedChange>(cacheKey(id));
      if (hit !== undefined) {
        if (hit != null) {
          out[id] = hit;
          out[id.toLowerCase()] = hit;
        }
        continue;
      }
      misses.push(id);
    }

    if (misses.length > 0) {
      const flightKey = `price-change-flight:${misses
        .map((id) => id.toLowerCase())
        .sort()
        .join(",")}`;
      // localOnly: this key only coalesces concurrent identical miss-batches in
      // this process; the per-id cache above is the real store.
      const changes = await getOrSet(
        flightKey,
        () => getServices().tokens.getPriceChanges(misses),
        5_000,
        { localOnly: true },
      );

      for (const id of misses) {
        const value =
          changes[id] ?? changes[id.toLowerCase()] ?? null;
        const pct =
          typeof value === "number" && Number.isFinite(value) ? value : null;
        set(cacheKey(id), pct, pct != null ? CHANGE_TTL_MS : CHANGE_TTL_NULL_MS);
        if (pct != null) {
          out[id] = pct;
          out[id.toLowerCase()] = pct;
        }
      }
    }

    // s-maxage matches the per-id positive TTL — a CDN copy must not outlive
    // the freshness the server itself enforces.
    return Response.json(out, { headers: publicCache(30, 60) });
  } catch (e) {
    console.error("GET /api/price-changes", e);
    return apiError(e);
  }
}
