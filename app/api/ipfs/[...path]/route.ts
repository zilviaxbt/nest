import { NextRequest } from "next/server";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { readBoundedBody } from "@/lib/http/read-bounded-body";
import { validIpfsPath } from "@/lib/img-proxy";

/**
 * IPFS image proxy — serves token logos whose canonical home is IPFS from
 * OUR origin, because public gateways rate-limit browser bursts into
 * letter-avatar fallbacks (see lib/img-proxy.ts for the full story).
 *
 * IPFS content is immutable (content-addressed), so a success is cached
 * in-process AND marked immutable for the browser/CDN — each image costs
 * one upstream fetch per process lifetime. Failures are negative-cached
 * briefly so a dead CID can't stampede the gateways through us.
 */

const GATEWAYS = [
  "https://ipfs.io/ipfs/",
  "https://dweb.link/ipfs/",
  "https://w3s.link/ipfs/",
] as const;

/** Refuse absurd payloads — logos are small; 8MB covers any real one. */
const MAX_BYTES = 8 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 8_000;
/** Separate CIDs must not multiply the per-download budget without a bound. */
const MAX_INFLIGHT = 8;
/** Positive cache: entries + total-bytes bounded LRU (Map iteration order). */
const CACHE_MAX_ENTRIES = 800;
const CACHE_MAX_BYTES = 64 * 1024 * 1024;
const NEGATIVE_TTL_MS = 60_000;

type CacheHit = { buf: ArrayBuffer; type: string };
const cache = new Map<string, CacheHit>();
let cacheBytes = 0;
const negative = new Map<string, number>();
const inflight = new Map<string, Promise<CacheHit | null>>();

function remember(path: string, hit: CacheHit): void {
  cacheBytes -= cache.get(path)?.buf.byteLength ?? 0;
  cache.delete(path);
  cache.set(path, hit);
  cacheBytes += hit.buf.byteLength;
  while (cache.size > CACHE_MAX_ENTRIES || cacheBytes > CACHE_MAX_BYTES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cacheBytes -= cache.get(oldest)?.buf.byteLength ?? 0;
    cache.delete(oldest);
  }
}

async function fetchFromGateways(path: string): Promise<CacheHit | null> {
  for (const base of GATEWAYS) {
    try {
      const res = await fetch(`${base}${path}`, {
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        headers: { accept: "image/*" },
        cache: "no-store",
      });
      if (!res.ok) {
        await res.body?.cancel();
        continue;
      }
      const type = (res.headers.get("content-type") ?? "application/octet-stream")
        .split(";", 1)[0].trim().toLowerCase();
      // Gateways answer HTML error/interstitial pages with 200 sometimes —
      // an image (or octet-stream some gateways use) is the only honest pass.
      // SVG is an active document on top-level navigation from our origin.
      if (type === "image/svg+xml" || !/^(?:image\/(?:png|jpeg|gif|webp|avif|bmp|x-icon|vnd.microsoft.icon)|application\/octet-stream)$/.test(type)) {
        await res.body?.cancel();
        continue;
      }
      const buf = await readBoundedBody(res, MAX_BYTES);
      if (buf.byteLength === 0) continue;
      return { buf, type };
    } catch {
      // Timeout/network — try the next gateway.
    }
  }
  return null;
}

export async function GET(
  request: NextRequest,
  ctx: { params: Promise<{ path: string[] }> },
) {
  const limited = await enforceRateLimit(request, "ipfs-img", 600);
  if (limited) return limited;

  const { path: segments } = await ctx.params;
  const path = (segments ?? []).join("/");
  if (!validIpfsPath(path)) {
    return new Response("bad ipfs path", { status: 400 });
  }

  const hit = cache.get(path);
  if (hit) {
    return new Response(hit.buf, {
      headers: {
        "content-type": hit.type,
        "cache-control": "public, max-age=604800, immutable",
        "content-security-policy": "default-src 'none'; sandbox",
      },
    });
  }
  const negUntil = negative.get(path);
  if (negUntil && Date.now() < negUntil) {
    return new Response("not found", { status: 404 });
  }

  let flight = inflight.get(path);
  if (!flight) {
    if (inflight.size >= MAX_INFLIGHT) {
      return new Response("image proxy busy", { status: 503, headers: { "retry-after": "1" } });
    }
    flight = fetchFromGateways(path).finally(() => inflight.delete(path));
    inflight.set(path, flight);
  }
  const fetched = await flight;

  if (!fetched) {
    negative.set(path, Date.now() + NEGATIVE_TTL_MS);
    if (negative.size > 2_000) {
      const oldest = negative.keys().next().value;
      if (oldest !== undefined) negative.delete(oldest);
    }
    return new Response("not found", { status: 404 });
  }

  remember(path, fetched);
  return new Response(fetched.buf, {
    headers: {
      "content-type": fetched.type,
      "cache-control": "public, max-age=604800, immutable",
      "content-security-policy": "default-src 'none'; sandbox",
    },
  });
}
