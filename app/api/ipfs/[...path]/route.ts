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

/**
 * dweb.link and w3s.link answer a path request by redirecting to their own
 * subdomain gateway (<cid>.ipfs.dweb.link), so redirects are followed by
 * hand and only onto a configured gateway host or its per-CID subdomain,
 * over https on the default port, at most MAX_REDIRECTS times. A redirect
 * anywhere else could aim the droplet at internal addresses (the metadata
 * service, loopback, the WireGuard peer); that gateway counts as failed and
 * the next one is tried.
 */
const GATEWAY_HOP_RES = GATEWAYS.map((base) => {
  const host = new URL(base).hostname.replace(/\./g, "\\.");
  return new RegExp(`^(?:[a-z0-9]{1,63}\\.ipfs\\.)?${host}$`);
});
const MAX_REDIRECTS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function isGatewayHop(target: URL): boolean {
  return target.protocol === "https:" && !target.port && !target.username && !target.password &&
    GATEWAY_HOP_RES.some((re) => re.test(target.hostname));
}

/**
 * What we re-serve: any image type without a structured-syntax suffix
 * (png, jpeg, apng, heic, jxl, tiff…, as gateways label them), SVG, and the
 * octet-stream some gateways label images with. HTML, XML, other +xml image
 * types (a browser opens those as XML documents) and everything else are
 * refused. Media-type parameters are stripped before the match.
 */
const SERVABLE_TYPE_RE = /^(?:image\/(?:svg\+xml|[a-z0-9][a-z0-9.-]*)|application\/octet-stream)$/;

/**
 * Sent on EVERY answer, hits and misses alike. These bytes are untrusted
 * upstream content served from OUR origin: an image inside <img> never runs
 * script, but the same URL opened in a tab is a document, an SVG can carry
 * <script>, and wallet session tokens live in this origin's localStorage.
 * The sandbox gives that document an opaque origin with scripts off,
 * default-src 'none' stops it loading anything, and inline styles stay so
 * SVG logos still draw. nosniff is repeated here (next.config sets it too)
 * so this route does not depend on that file.
 */
const SAFETY_HEADERS = {
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
  "x-content-type-options": "nosniff",
} as const;

/** Refuse absurd payloads — logos are small; 8MB covers any real one. */
const MAX_BYTES = 8 * 1024 * 1024;
/**
 * Per gateway: one budget for its answer and redirect hops, and a fresh one
 * for its body read once that read holds a slot. No slot is held longer than
 * this, which is shorter than MAX_WAIT_MS.
 */
const FETCH_TIMEOUT_MS = 8_000;
/**
 * Upstream bodies being read at once, across all paths. Each one may buffer
 * up to MAX_BYTES, so this is what bounds the proxy's transient memory
 * (8 × 8MB) however many distinct CIDs arrive together. Only the body read
 * takes a slot. Waiting for a gateway to answer, following its redirects and
 * refusing its answer buffer nothing, so a slow gateway, or a CID no gateway
 * can find, never keeps another path's logo waiting.
 */
const UPSTREAM_SLOTS = 8;
/**
 * A cold page asks for dozens of distinct logos at once (every deploy empties
 * the cache), so a path whose body finds every slot taken waits for one, in
 * arrival order, instead of failing. A waiting path keeps its gateway's answer
 * open but unread, so it buffers nothing. Only a full queue or a wait longer
 * than MAX_WAIT_MS answers busy.
 */
const MAX_WAITERS = 256;
const MAX_WAIT_MS = 10_000;
/** Positive cache: entries + total-bytes bounded LRU (Map iteration order). */
const CACHE_MAX_ENTRIES = 800;
const CACHE_MAX_BYTES = 64 * 1024 * 1024;
const NEGATIVE_TTL_MS = 60_000;

type CacheHit = { buf: ArrayBuffer; type: string };
/** No upstream slot came free in time: a verdict about this moment, never about the CID. */
const BUSY = "busy";
type Fetched = CacheHit | null | typeof BUSY;
const cache = new Map<string, CacheHit>();
let cacheBytes = 0;
const negative = new Map<string, number>();
const inflight = new Map<string, Promise<Fetched>>();

let slotsInUse = 0;
/** FIFO: each entry hands its path a slot. */
const waiting: Array<() => void> = [];

/** True once the caller holds an upstream slot; false when the queue is full or the wait ran out. */
function acquireSlot(): Promise<boolean> {
  if (slotsInUse < UPSTREAM_SLOTS) {
    slotsInUse += 1;
    return Promise.resolve(true);
  }
  if (waiting.length >= MAX_WAITERS) return Promise.resolve(false);
  return new Promise((resolve) => {
    const grant = () => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      const index = waiting.indexOf(grant);
      if (index !== -1) waiting.splice(index, 1);
      resolve(false);
    }, MAX_WAIT_MS);
    waiting.push(grant);
  });
}

/** A freed slot passes straight to the oldest waiter, so a newcomer never jumps the queue. */
function releaseSlot(): void {
  const next = waiting.shift();
  if (next) next();
  else slotsInUse -= 1;
}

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

function imageResponse(hit: CacheHit): Response {
  return new Response(hit.buf, {
    headers: {
      "content-type": hit.type,
      "cache-control": "public, max-age=604800, immutable",
      ...SAFETY_HEADERS,
    },
  });
}

function textResponse(body: string, status: number, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { ...headers, ...SAFETY_HEADERS } });
}

/**
 * One gateway's answer, with its redirects followed under isGatewayHop's
 * rules. Null when it redirected anywhere else, or too many times. The
 * caller's signal covers every hop and the body read after it.
 */
async function fetchGateway(url: string, signal: AbortSignal): Promise<Response | null> {
  let target = new URL(url);
  for (let hops = 0; ; hops++) {
    const res = await fetch(target.href, {
      signal,
      headers: { accept: "image/*" },
      cache: "no-store",
      redirect: "manual",
    });
    if (!REDIRECT_STATUSES.has(res.status)) return res;
    await res.body?.cancel();
    const location = res.headers.get("location");
    if (!location || hops >= MAX_REDIRECTS) return null;
    target = new URL(location, target);
    if (!isGatewayHop(target)) return null;
  }
}

/** One path's upstream work, run once per path however many requests join it. */
async function fetchFromGateways(path: string): Promise<Fetched> {
  for (const base of GATEWAYS) {
    const controller = new AbortController();
    const expire = () => controller.abort(new DOMException("Upstream request timed out", "TimeoutError"));
    let timer = setTimeout(expire, FETCH_TIMEOUT_MS);
    try {
      const res = await fetchGateway(`${base}${path}`, controller.signal);
      if (!res) continue;
      if (!res.ok) {
        await res.body?.cancel();
        continue;
      }
      const type = (res.headers.get("content-type") ?? "application/octet-stream")
        .split(";", 1)[0].trim().toLowerCase();
      // Gateways answer HTML error/interstitial pages with 200 sometimes —
      // an image (or octet-stream some gateways use) is the only honest pass.
      // SVG passes as well: SAFETY_HEADERS make it inert when opened directly.
      if (!SERVABLE_TYPE_RE.test(type)) {
        await res.body?.cancel();
        continue;
      }
      // Only the body read needs a slot. The clock stops while this path
      // waits for one, and the read gets a budget of its own.
      clearTimeout(timer);
      if (!(await acquireSlot())) {
        await res.body?.cancel().catch(() => undefined);
        return BUSY;
      }
      timer = setTimeout(expire, FETCH_TIMEOUT_MS);
      let buf: ArrayBuffer;
      try {
        buf = await readBoundedBody(res, MAX_BYTES);
      } finally {
        releaseSlot();
      }
      if (buf.byteLength === 0) continue;
      return { buf, type };
    } catch {
      // Timeout/network — try the next gateway.
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

export async function GET(
  request: NextRequest,
  ctx: { params: Promise<{ path: string[] }> },
) {
  const limited = await enforceRateLimit(request, "ipfs-img", 600);
  if (limited) {
    for (const [name, value] of Object.entries(SAFETY_HEADERS)) limited.headers.set(name, value);
    return limited;
  }

  const { path: segments } = await ctx.params;
  const path = (segments ?? []).join("/");
  if (!validIpfsPath(path)) {
    return textResponse("bad ipfs path", 400);
  }

  const hit = cache.get(path);
  if (hit) return imageResponse(hit);
  const negUntil = negative.get(path);
  if (negUntil && Date.now() < negUntil) {
    return textResponse("not found", 404);
  }

  // Joiners share the path's flight, and with it its place in the slot queue.
  let flight = inflight.get(path);
  if (!flight) {
    flight = fetchFromGateways(path).finally(() => inflight.delete(path));
    inflight.set(path, flight);
  }
  const fetched = await flight;

  if (fetched === BUSY) {
    // Not negative-cached, and no-store so nothing between us and the
    // browser keeps it either: the next request for this path tries afresh.
    return textResponse("image proxy busy", 503, { "retry-after": "1", "cache-control": "no-store" });
  }
  if (!fetched) {
    negative.set(path, Date.now() + NEGATIVE_TTL_MS);
    if (negative.size > 2_000) {
      const oldest = negative.keys().next().value;
      if (oldest !== undefined) negative.delete(oldest);
    }
    return textResponse("not found", 404);
  }

  remember(path, fetched);
  return imageResponse(fetched);
}
