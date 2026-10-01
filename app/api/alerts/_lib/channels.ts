/**
 * The external-channel capability (GET /api/alerts/channels), shaped and
 * memoised for the BFF. It is the same for every visitor — config, not data —
 * so one upstream read serves everyone for CHANNELS_CACHE_MS, and only a
 * successful, well-formed answer is kept: an outage is retried on the next
 * request instead of pinning "no channels" for a minute.
 */

import { z } from "zod";

import type { AlertChannelsResponse } from "@/lib/alerts-shared/types";

export const CHANNELS_CACHE_MS = 60_000;

/** Telegram bot usernames: 5–32 chars, letter first (backend/src/alerts/externalChannels.ts). */
const BOT_USERNAME_RE = /^[A-Za-z][A-Za-z0-9_]{4,31}$/;

/**
 * Exactly the capability fields and nothing else: whatever else an upstream
 * body might carry never reaches a browser through this route.
 */
const upstreamSchema = z.object({
  telegram: z.object({
    available: z.boolean(),
    botUsername: z.string().regex(BOT_USERNAME_RE).nullable(),
  }),
  discord: z.object({ available: z.boolean() }),
});

/** The relayed body as the UI may read it, or null when it is not a capability. */
export function shapeChannelsCapability(body: unknown): AlertChannelsResponse | null {
  const parsed = upstreamSchema.safeParse(body);
  if (!parsed.success) return null;
  const { telegram, discord } = parsed.data;
  // A username without availability is not a capability the UI may act on.
  const telegramOn = telegram.available && telegram.botUsername !== null;
  return {
    telegram: { available: telegramOn, botUsername: telegramOn ? telegram.botUsername : null },
    discord: { available: discord.available },
  };
}

let cached: { body: AlertChannelsResponse; expiresAt: number } | null = null;

export function readCachedChannels(now: number): AlertChannelsResponse | null {
  return cached && cached.expiresAt > now ? cached.body : null;
}

export function cacheChannels(body: AlertChannelsResponse, now: number): void {
  cached = { body, expiresAt: now + CHANNELS_CACHE_MS };
}

/** Test seam: forget the memoised capability. */
export function resetChannelsCacheForTests(): void {
  cached = null;
}
