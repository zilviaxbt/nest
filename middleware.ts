import { NextResponse, type NextRequest } from "next/server";
import {
  classifyUserAgent,
  normalizeTrafficPath,
  reportTrafficEvent,
  truncateClientIp,
} from "@/lib/observability/traffic-reporter";

/**
 * Observes every public request for Nest Ops Traffic monitoring.
 *
 * Edge middleware cannot see the final response status for rewritten requests,
 * so we record volume, path, client class, and IP pressure here. Nest API
 * status codes are recorded in-process on the backend; swap 4xx/429s still
 * flow through Swap Ops.
 *
 * Failures are swallowed — observability must never break page loads.
 */
export function middleware(req: NextRequest) {
  try {
    const { pathname } = req.nextUrl;
    // Skip Next internals and static assets — not useful for attack signals.
    if (
      pathname.startsWith("/_next") ||
      pathname.startsWith("/favicon") ||
      pathname.match(/\.(ico|png|jpg|jpeg|gif|svg|webp|woff2?|ttf|css|js|map)$/i)
    ) {
      return NextResponse.next();
    }

    const ipRaw =
      req.headers.get("cf-connecting-ip") ||
      req.headers.get("x-real-ip") ||
      (req.headers.get("x-forwarded-for") ?? "").split(",")[0]?.trim() ||
      "unknown";

    const contentLength = Number.parseInt(req.headers.get("content-length") ?? "", 10);
    reportTrafficEvent({
      source: "web",
      kind: "hit",
      method: req.method,
      path: normalizeTrafficPath(pathname),
      ip: truncateClientIp(ipRaw),
      uaClass: classifyUserAgent(req.headers.get("user-agent")),
      bytesIn: Number.isFinite(contentLength) && contentLength > 0 ? contentLength : undefined,
    });
  } catch {
    // ignore
  }

  const res = NextResponse.next();
  // Non-production surfaces must never enter a search index: any deploy that
  // sets NEST_NOINDEX (staging), and the alpha hostname (which is served by
  // the production process, so an env flag alone cannot distinguish it).
  const host = req.headers.get("host") ?? "";
  if (process.env.NEST_NOINDEX || /^(staging|alpha)\./i.test(host)) {
    res.headers.set("X-Robots-Tag", "noindex, nofollow");
  }
  return res;
}

export const config = {
  matcher: [
    /*
     * Match all paths except Next static assets (also filtered above).
     */
    "/((?!_next/static|_next/image|.*\\.(?:ico|png|jpg|jpeg|gif|svg|webp|woff2?|ttf|css|js|map)$).*)",
  ],
};
