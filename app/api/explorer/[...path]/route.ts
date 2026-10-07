import { NextRequest } from "next/server";
import { env } from "@/lib/env";
import { publicCache } from "@/lib/http/cache-headers";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { nestApiHeaders } from "@/lib/http/nest-api";
import { getOrSet } from "@/lib/indexer/cache";
import { rateLimit } from "@/lib/rate-limit";

/**
 * BFF proxy for the Nest backend explorer API. Client components call
 * `/api/explorer/*`; this forwards to `${NEST_API_URL}/explorer/*` so the
 * backend URL and any secrets stay server-side. GET only, allowlisted roots,
 * bounded timeout, and no leakage of internal errors.
 */
const ALLOWED_ROOTS = new Set([
  "overview",
  "health",
  "blocks",
  "transactions",
  "addresses",
  "tokens",
  "contracts",
  "pools",
  "search",
  "node",
]);

/**
 * Cache TTL (seconds) per path root, mirroring the revalidate windows the SSR
 * twin uses (lib/explorer/client.ts) so client polling and server rendering
 * agree on freshness. The proxy itself stays no-store toward Nest — the
 * getOrSet micro-cache below is the real cache layer (this deployment has no
 * CDN, so the matching s-maxage header alone shields nothing).
 */
const GET_TTL_SECONDS: Record<string, number> = {
  overview: 3,
  health: 5,
  blocks: 3,
  transactions: 3,
  addresses: 5,
  tokens: 5,
  contracts: 30,
  pools: 15,
  search: 2,
  node: 5,
};

const SAFE_SEGMENT = /^[A-Za-z0-9_.-]+$/;

/**
 * Resolves the upstream URL for an explorer path. Segments are joined onto the
 * `/explorer/` base with the WHATWG parser and the result must still sit under
 * that base, so a path that normalises its way out of the prefix is rejected by
 * construction rather than by blacklisting traversal spellings.
 */
function resolveExplorerUrl(path: string[], search: string): URL | null {
  try {
    const base = new URL(`${env.NEST_API_URL}/explorer/`);
    const target = new URL(path.map(encodeURIComponent).join("/"), base);
    if (target.origin !== base.origin || !target.pathname.startsWith(base.pathname)) {
      return null;
    }
    target.search = search;
    return target;
  } catch {
    return null;
  }
}

/** The pieces of an upstream reply the proxy forwards (and, when OK, caches). */
type UpstreamReply = { status: number; contentType: string; body: string };

/**
 * Thrown inside the getOrSet loader so a non-OK upstream reply escapes the
 * cache: errors must pass through with their status but never be shared.
 */
class UpstreamNotOk extends Error {
  constructor(readonly reply: UpstreamReply) {
    super(`explorer upstream ${reply.status}`);
  }
}

async function fetchExplorerUpstream(target: URL, method: "GET" | "POST"): Promise<UpstreamReply> {
  const res = await fetch(target, {
    method,
    signal: AbortSignal.timeout(method === "POST" ? 30_000 : 15_000),
    headers: {
      accept: "application/json",
      ...(method === "POST" ? { "content-type": "application/json" } : {}),
      ...nestApiHeaders(),
    },
    body: method === "POST" ? "{}" : undefined,
    cache: "no-store",
  });
  return {
    status: res.status,
    contentType: res.headers.get("content-type") ?? "application/json",
    body: await res.text(),
  };
}

async function proxyExplorer(request: NextRequest, path: string[], method: "GET" | "POST") {
  if (!path?.length || !ALLOWED_ROOTS.has(path[0])) {
    return Response.json({ error: "Not found" }, { status: 404 });
  }
  if (!path.every((seg) => SAFE_SEGMENT.test(seg) && seg !== "." && seg !== "..")) {
    return Response.json({ error: "Invalid path" }, { status: 400 });
  }

  const target = resolveExplorerUrl(path, request.nextUrl.search);
  if (!target) {
    return Response.json({ error: "Invalid path" }, { status: 400 });
  }

  const ttl = GET_TTL_SECONDS[path[0]];
  try {
    if (method === "GET" && ttl) {
      // In-process micro-cache with single-flight: every open tab polls these
      // endpoints (health each 30s site-wide, transactions each 8s per explorer
      // viewer), and without it each poll was its own Postgres read on the
      // disk-bound backend. Only OK replies are cached, at the TTL the
      // Cache-Control header already declares acceptable.
      const reply = await getOrSet(
        `explorer:${path.join("/")}:${request.nextUrl.search}`,
        async () => {
          const fresh = await fetchExplorerUpstream(target, method);
          if (fresh.status < 200 || fresh.status >= 300) throw new UpstreamNotOk(fresh);
          return fresh;
        },
        ttl * 1000,
      );
      return new Response(reply.body, {
        status: reply.status,
        headers: { "content-type": reply.contentType, ...publicCache(ttl, ttl * 2) },
      });
    }

    // The backfill POST triggers upstream work and must go straight through.
    const reply = await fetchExplorerUpstream(target, method);
    return new Response(reply.body, {
      status: reply.status,
      headers: { "content-type": reply.contentType },
    });
  } catch (e) {
    if (e instanceof UpstreamNotOk) {
      return new Response(e.reply.body, {
        status: e.reply.status,
        headers: { "content-type": e.reply.contentType },
      });
    }
    return Response.json({ error: "Explorer backend unavailable" }, { status: 502 });
  }
}

export async function GET(request: NextRequest, context: { params: Promise<{ path: string[] }> }) {
  // Generous bucket: explorer pages fan out to several endpoints and poll a few
  // of them, but even busy tabs stay far below this; scrapers do not.
  const limited = await enforceRateLimit(request, "explorer", 300);
  if (limited) return limited;

  const { path } = await context.params;
  return proxyExplorer(request, path, "GET");
}

/**
 * Backfill admission. Jobs are public and idempotent, but every visitor shares
 * one backend worker, so aggregate admission is bounded as well as each IP's.
 * The per-IP budget must stay well under the shared one: at equal budgets a
 * single client running at its own cap would shut every other visitor out.
 * A page refused here waits and asks again (AddressBackfillBanner).
 *
 * Each address is admitted once a minute at most. Every view of an address
 * page with no indexed history asks for a backfill, including one whose scan
 * already finished with nothing found, so without this one popular page would
 * spend the whole shared budget. A repeat ask within the minute is answered
 * with the job's status instead. Only an address still idle, because its last
 * ask was refused, competes for the budget again.
 */
const BACKFILL_PER_IP_PER_MINUTE = 3;
const BACKFILL_GLOBAL_PER_MINUTE = 30;
const BACKFILL_PER_ADDRESS_WINDOW_MS = 60_000;
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

/** The backend's status for a job an earlier ask queued, or null when there is no such job. */
async function queuedBackfill(request: NextRequest, path: string[]): Promise<Response | null> {
  const res = await proxyExplorer(request, path, "GET");
  if (!res.ok) return null;
  const data = (await res.json().catch(() => null)) as { backfill?: { status?: unknown } } | null;
  const status = data?.backfill?.status;
  return typeof status === "string" && status !== "idle" ? Response.json(data) : null;
}

export async function POST(request: NextRequest, context: { params: Promise<{ path: string[] }> }) {
  // Backfill triggers upstream work — much tighter than the read bucket.
  const limited = await enforceRateLimit(request, "explorer-backfill", BACKFILL_PER_IP_PER_MINUTE);
  if (limited) return limited;

  const { path } = await context.params;
  // Only allow POST on address backfill endpoints.
  if (path.length !== 3 || path[0] !== "addresses" || path[2] !== "backfill") {
    return Response.json({ error: "Not found" }, { status: 404 });
  }
  // Only a real address can queue a job, so nothing else may spend the shared budget.
  if (!ADDRESS_RE.test(path[1])) {
    return Response.json({ error: "Invalid address" }, { status: 400 });
  }
  if (!(await rateLimit(`explorer-backfill:addr:${path[1].toLowerCase()}`, 1, BACKFILL_PER_ADDRESS_WINDOW_MS))) {
    const queued = await queuedBackfill(request, path);
    if (queued) return queued;
  }
  if (
    !(await rateLimit("explorer-backfill:global", BACKFILL_GLOBAL_PER_MINUTE, 60_000, {
      onRedisFailure: "fail-closed",
    }))
  ) {
    return Response.json({ error: "Backfill busy. Please retry shortly." }, {
      status: 429, headers: { "retry-after": "60" },
    });
  }
  return proxyExplorer(request, path, "POST");
}
