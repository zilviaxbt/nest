import type { NextRequest } from "next/server";

import { apiError } from "@/lib/api-error";
import { getClientIp } from "@/lib/http/client-ip";
import { rateLimit, type RateLimitMode } from "@/lib/rate-limit";
import {
  classifyUserAgent,
  normalizeTrafficPath,
  reportTrafficEvent,
  truncateClientIp,
} from "@/lib/observability/traffic-reporter";

/** Returns a 429 Response when limited; otherwise null. */
export async function enforceRateLimit(
  req: NextRequest,
  bucket: string,
  limit: number,
  windowMs = 60_000,
  onRedisFailure: RateLimitMode = "fail-open",
): Promise<Response | null> {
  const ip = getClientIp(req);
  const allowed = await rateLimit(`${bucket}:ip:${ip}`, limit, windowMs, { onRedisFailure });
  if (allowed) return null;

  reportTrafficEvent({
    source: "web",
    kind: "rate_limited",
    method: req.method,
    path: normalizeTrafficPath(req.nextUrl.pathname),
    status: 429,
    ip: truncateClientIp(ip),
    uaClass: classifyUserAgent(req.headers.get("user-agent")),
    message: `bucket=${bucket}`,
  });

  return apiError(new Error("Too many requests"), 429);
}
