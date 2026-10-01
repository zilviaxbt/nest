import type { NextRequest } from "next/server";

import {
  cacheChannels,
  CHANNELS_CACHE_MS,
  readCachedChannels,
  shapeChannelsCapability,
} from "@/app/api/alerts/_lib/channels";
import { relayAlerts } from "@/app/api/alerts/_lib/upstream";
import { apiError } from "@/lib/api-error";
import { privateNoStore, publicCache } from "@/lib/http/cache-headers";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";

/**
 * GET — which external delivery channels (Telegram, Discord) this deployment
 * offers, so the Alerts Center renders a row only for a channel that is real.
 *
 * Session-free on purpose: the answer is config, identical for every visitor,
 * and carries no wallet and no destination — the public Telegram bot username
 * is the one value in it, and it travels here rather than through any
 * NEXT_PUBLIC_ variable. Memoised for a minute in this process and cacheable
 * downstream for the same minute.
 * → { telegram: { available, botUsername }, discord: { available } }
 */
export async function GET(request: NextRequest) {
  try {
    const limited = await enforceRateLimit(request, "alerts-channels", 120);
    if (limited) return limited;

    const maxAgeSec = CHANNELS_CACHE_MS / 1000;
    const now = Date.now();
    const hit = readCachedChannels(now);
    if (hit) return Response.json(hit, { headers: publicCache(maxAgeSec, maxAgeSec) });

    const upstream = await relayAlerts({
      path: "channels",
      method: "GET",
      route: "GET /api/alerts/channels",
    });
    if (!upstream.ok) return upstream;

    const body = shapeChannelsCapability(await upstream.json().catch(() => null));
    if (!body) {
      // relayAlerts' own 502 shape: a malformed capability is upstream trouble.
      console.error("[alerts] GET /api/alerts/channels upstream answered an unreadable capability");
      return Response.json(
        { error: "Alerts service is unavailable" },
        { status: 502, headers: privateNoStore() },
      );
    }
    cacheChannels(body, now);
    return Response.json(body, { headers: publicCache(maxAgeSec, maxAgeSec) });
  } catch (e) {
    console.error("GET /api/alerts/channels", e);
    return apiError(e);
  }
}
