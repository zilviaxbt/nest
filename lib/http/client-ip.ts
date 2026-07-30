import type { NextRequest } from "next/server";

import { env } from "@/lib/env";

/**
 * The single client-IP resolver for the whole app (swap routes included, via
 * app/api/swap/_lib/http.ts) so every rate-limit bucket is keyed off the same
 * value behind the same CDN.
 *
 * Forwarded headers are written by whoever spoke to us last, so a client that can
 * reach the Next server directly can rotate them per request and hand itself a
 * fresh bucket. They are only read when TRUST_PROXY_HEADERS names a proxy that
 * actually rewrites them. Even correctly resolved, an IP is a weak identifier
 * (NAT, mobile carriers, cheap address rotation) — the per-wallet limits are the
 * load-bearing control.
 */

const UNKNOWN_IP = "unknown";

/** Bucket keys land in Redis and in the in-memory fallback map — keep them short. */
const MAX_IP_LENGTH = 64;

function headerIp(req: NextRequest, name: string): string | null {
  const value = req.headers.get(name)?.trim();
  return value ? value.slice(0, MAX_IP_LENGTH) : null;
}

/**
 * A proxy appends to x-forwarded-for, so only the rightmost entries were written
 * by our own infrastructure; anything further left came from the client.
 *
 * Counting from the right is the correct algorithm but it needs to know how many
 * hops are ours, and guessing is worse than not counting. With TRUSTED_PROXY_HOPS
 * unset we keep the historical behaviour — the leftmost entry — because the failure
 * modes are not symmetric: reading the leftmost entry trusts a value the client can
 * choose (so a determined caller can dodge its own limit), while guessing one hop
 * on a two-hop path returns the EDGE's address for every request and collapses
 * every user behind that edge into one bucket, throttling people who did nothing.
 *
 * So: set TRUSTED_PROXY_HOPS to the number of proxies you actually run. Until it is
 * set, per-IP limits are accident-prevention rather than abuse-prevention — which
 * is all they were before this existed.
 */
function forwardedForIp(req: NextRequest): string | null {
  const raw = req.headers.get("x-forwarded-for");
  if (!raw) return null;
  const hops = raw
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (hops.length === 0) return null;
  const hopsFromRight = env.TRUSTED_PROXY_HOPS;
  const index = hopsFromRight == null ? 0 : Math.max(hops.length - hopsFromRight, 0);
  return hops[index]!.slice(0, MAX_IP_LENGTH);
}

/** Best-effort client IP from the proxy headers this deployment trusts. */
export function getClientIp(req: NextRequest): string {
  switch (env.TRUST_PROXY_HEADERS) {
    case "none":
      return UNKNOWN_IP;
    case "cloudflare":
      return headerIp(req, "cf-connecting-ip") ?? UNKNOWN_IP;
    case "x-real-ip":
      return headerIp(req, "x-real-ip") ?? UNKNOWN_IP;
    case "x-forwarded-for":
      return forwardedForIp(req) ?? UNKNOWN_IP;
    default:
      return (
        headerIp(req, "cf-connecting-ip") ??
        headerIp(req, "x-real-ip") ??
        forwardedForIp(req) ??
        UNKNOWN_IP
      );
  }
}
