import { NextRequest } from "next/server";

import { apiError } from "@/lib/api-error";
import { env } from "@/lib/env";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { nestApiHeaders } from "@/lib/http/nest-api";
import { monitorBaseUrl, warroomEnabled } from "@/lib/warroom/access";
import { buildWarRoomSnapshot } from "@/lib/warroom/dto";

/**
 * War Room aggregation route — the ONLY place the browser gets ops data from.
 *
 * Fans out server-side to the backend REST API (:4000) and the loopback ops
 * monitor (:9090, metrics.json), then whitelist-constructs a redacted DTO
 * (lib/warroom/dto.ts). The monitor payload contains backend config INCLUDING
 * the keyed RPC URL, so no upstream body is ever forwarded — only the shaped
 * snapshot leaves this process.
 *
 * Every upstream is optional: short timeouts, failures become nulls, and the
 * DTO renders "unreachable" honestly with the backend fully down.
 */

// Gating depends on runtime env and every response is live ops data.
export const dynamic = "force-dynamic";

const UPSTREAM_TIMEOUT_MS = 2500;

async function fetchJson(url: string, headers?: Record<string, string>): Promise<unknown> {
  try {
    const res = await fetch(url, {
      headers,
      cache: "no-store",
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

export async function GET(request: NextRequest) {
  // Bare 404 while disabled so the route's existence leaks nothing.
  if (!warroomEnabled()) return new Response(null, { status: 404 });

  try {
    const limited = await enforceRateLimit(request, "warroom", 60);
    if (limited) return limited;

    const headers = nestApiHeaders();
    const [monitor, stats, explorerHealth, apiHealth] = await Promise.all([
      fetchJson(`${monitorBaseUrl()}/metrics.json`),
      fetchJson(`${env.NEST_API_URL}/stats`, headers),
      fetchJson(`${env.NEST_API_URL}/explorer/health`, headers),
      fetchJson(`${env.NEST_API_URL}/health`, headers),
    ]);

    const snapshot = buildWarRoomSnapshot({ monitor, stats, explorerHealth, apiHealth });
    return Response.json(snapshot, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    console.error("GET /api/warroom", e);
    return apiError(e);
  }
}
