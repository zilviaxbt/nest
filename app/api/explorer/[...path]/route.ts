import { NextRequest } from "next/server";
import { env } from "@/lib/env";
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
    return new Response(body, {
      status: res.status,
      headers: { "content-type": res.headers.get("content-type") ?? "application/json" },
    });
  } catch {
    return Response.json({ error: "Explorer backend unavailable" }, { status: 502 });
  }
}

export async function GET(request: NextRequest, context: { params: Promise<{ path: string[] }> }) {
  const { path } = await context.params;
  return proxyExplorer(request, path, "GET");
}

export async function POST(request: NextRequest, context: { params: Promise<{ path: string[] }> }) {
  const { path } = await context.params;
  // Only allow POST on address backfill endpoints.
  if (path.length !== 3 || path[0] !== "addresses" || path[2] !== "backfill") {
    return Response.json({ error: "Not found" }, { status: 404 });
  }
  return proxyExplorer(request, path, "POST");
}
