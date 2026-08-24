import { NextRequest } from "next/server";
import { apiError } from "@/lib/api-error";
import { env } from "@/lib/env";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { nestApiHeaders } from "@/lib/http/nest-api";
import { getOrSet } from "@/lib/indexer/cache";
import { publicCache } from "@/lib/http/cache-headers";
import { parseTapePage, SALE_CURSOR_RE } from "@/lib/nft/collection";

/**
 * BFF for a collection's sales tape (Stage B), cursor-paged newest-first.
 * The first page (no cursor) rides a short shared cache — it changes with
 * every sale; cursor pages are historical and cache longer. The defensive
 * parse drops malformed rows AND reports how many it dropped, so the tape
 * can disclose rather than silently thin out.
 */

const ADDR_RE = /^0x[a-fA-F0-9]{40}$/;

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ address: string }> },
) {
  const { address } = await params;
  if (!ADDR_RE.test(address)) return apiError("invalid collection address", 400);
  const limited = await enforceRateLimit(request, "nft-tape", 120);
  if (limited) return limited;

  const url = new URL(request.url);
  const rawCursor = (url.searchParams.get("cursor") ?? "").trim();
  const cursor = SALE_CURSOR_RE.test(rawCursor) ? rawCursor : "";
  const limitRaw = Number(url.searchParams.get("limit") ?? 50);
  const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(200, Math.floor(limitRaw))) : 50;

  const a = address.toLowerCase();
  const qs = new URLSearchParams({ limit: String(limit) });
  if (cursor) qs.set("cursor", cursor);

  try {
    const page = await getOrSet(
      `nft:tape:${a}:${cursor}:${limit}`,
      async () => {
        const res = await fetch(`${env.NEST_API_URL}/explorer/nft/collections/${a}/tape?${qs}`, {
          headers: nestApiHeaders(),
          signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok) throw new Error(`upstream ${res.status}`);
        return (await res.json()) as unknown;
      },
      cursor ? 300_000 : 15_000,
    );
    return Response.json(parseTapePage(page), {
      headers: publicCache(cursor ? 300 : 15, cursor ? 600 : 30),
    });
  } catch (e) {
    console.error("GET /api/nft/collection/tape", e);
    return apiError("sales tape unavailable", 502);
  }
}
