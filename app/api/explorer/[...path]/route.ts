import { NextRequest } from "next/server";
import { env } from "@/lib/env";
import { publicCache } from "@/lib/http/cache-headers";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { nestApiHeaders } from "@/lib/http/nest-api";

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
 * CDN TTL (seconds) per path root, mirroring the revalidate windows the SSR
 * twin uses (lib/explorer/client.ts) so client polling and server rendering
 * agree on freshness. The proxy itself stays no-store toward Nest — the
 * Cache-Control header is this route's single cache layer.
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

  try {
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
    const body = await res.text();
    const headers: Record<string, string> = {
      "content-type": res.headers.get("content-type") ?? "application/json",
    };
    // Successful GETs are safe to share briefly at the CDN; errors and the
    // backfill POST must never be.
    const ttl = GET_TTL_SECONDS[path[0]];
    if (method === "GET" && res.ok && ttl) {
      Object.assign(headers, publicCache(ttl, ttl * 2));
    }
    return new Response(body, { status: res.status, headers });
  } catch {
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

export async function POST(request: NextRequest, context: { params: Promise<{ path: string[] }> }) {
  // Backfill triggers upstream work — much tighter than the read bucket.
  const limited = await enforceRateLimit(request, "explorer-backfill", 10);
  if (limited) return limited;

  const { path } = await context.params;
  // Only allow POST on address backfill endpoints.
  if (path.length !== 3 || path[0] !== "addresses" || path[2] !== "backfill") {
    return Response.json({ error: "Not found" }, { status: 404 });
  }
  return proxyExplorer(request, path, "POST");
}
