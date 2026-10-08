import type { NextRequest } from "next/server";
import { isIP } from "node:net";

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

/**
 * Only a well-formed address becomes a bucket key, so header junk never reaches
 * Redis keys or the in-memory limiter map. Every proxy we support writes bare
 * addresses, so this changes nothing for traffic that came through the edge.
 */
function validIp(value: string): string | null {
  return value.length <= MAX_IP_LENGTH && isIP(value) ? value : null;
}

function headerIp(req: NextRequest, name: string): string | null {
  const value = req.headers.get(name)?.trim();
  return value ? validIp(value) : null;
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
 * With TRUSTED_PROXY_HOPS set, counting is strict: a chain shorter than the count
 * did not pass through every proxy we run, so it is ignored rather than read from
 * its client-chosen leftmost end.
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
  if (hopsFromRight == null) return validIp(hops[0]!);
  if (hops.length < hopsFromRight) return null;
  return validIp(hops[hops.length - hopsFromRight]!);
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

/**
 * An unset TRUST_PROXY_HEADERS still means `all` (lib/env.ts), the historical
 * default, because flipping it to `none` would put every visitor of a deployment
 * that never set it into one shared bucket. `all` believes every supported header,
 * though, so production should name the one header its edge overwrites
 * (`cloudflare` on the droplets). Say so once per process, at startup.
 */
const UNSET_TRUST_WARNED = "__nestClientIpUnsetTrustWarned__";
type GlobalWithUnsetTrustWarning = typeof globalThis & { [UNSET_TRUST_WARNED]?: boolean };

function warnIfProxyTrustUnset(): void {
  if (process.env.NODE_ENV !== "production" || process.env.TRUST_PROXY_HEADERS?.trim()) return;
  const g = globalThis as GlobalWithUnsetTrustWarning;
  if (g[UNSET_TRUST_WARNED]) return;
  g[UNSET_TRUST_WARNED] = true;
  console.error(
    "[client-ip] TRUST_PROXY_HEADERS is unset, so every forwarded header is believed " +
      "(cf-connecting-ip, then x-real-ip, then x-forwarded-for) and a client that reaches " +
      "this server without passing the edge can choose its own rate-limit bucket. " +
      "Set it to the one header your edge overwrites (cloudflare on the droplets).",
  );
}

warnIfProxyTrustUnset();
