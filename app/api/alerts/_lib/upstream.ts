/**
 * Nest Alerts BFF — the one place that talks to the backend alerts router.
 *
 * Every `app/api/alerts/*` handler follows the same spine (spec §7):
 *   enforceRateLimit → requireWalletSession → owner === session.address (403)
 *   → zod (lib/alerts-shared) → this relay → no-store JSON.
 *
 * Identity is the session wallet and nothing else. The backend's `owner` field
 * is DATA scoping a query (its x-nest-api-token gate is OPEN when the token is
 * unset), so the address is stamped here from the proven session — a client is
 * never allowed to name whose alerts it is reading or writing.
 */

import { apiError } from "@/lib/api-error";
import { env } from "@/lib/env";
import { privateNoStore } from "@/lib/http/cache-headers";
import { fetchUpstream, UpstreamTimeoutError } from "@/lib/http/fetch-upstream";
import { nestApiHeaders } from "@/lib/http/nest-api";
import { rateLimit } from "@/lib/rate-limit";

/** Alerts calls are small Postgres reads/writes; they should never hang a page. */
const UPSTREAM_TIMEOUT_MS = 10_000;

/**
 * Second limiter for mutations, keyed by the PROVEN wallet rather than the IP,
 * and fail-closed: if Redis is down we would rather refuse writes than let one
 * wallet spray the rules table. Same idiom as profile-write.
 */
export async function limitByAddress(
  bucket: string,
  address: string,
  limit: number,
  windowMs = 60_000,
): Promise<Response | null> {
  const allowed = await rateLimit(`${bucket}:addr:${address.toLowerCase()}`, limit, windowMs, {
    onRedisFailure: "fail-closed",
  });
  return allowed ? null : apiError(new Error("Too many requests"), 429);
}

/**
 * The owner a request claims to act on must be the wallet it proved. Returns a
 * 403 Response on mismatch, or null to continue. Callers still send
 * `session.address` upstream — never the client's copy.
 */
export function requireOwnerMatchesSession(
  claimed: string,
  sessionAddress: string,
): Response | null {
  if (claimed.toLowerCase() === sessionAddress.toLowerCase()) return null;
  return Response.json(
    { error: "Session wallet does not match the alert owner" },
    { status: 403, headers: privateNoStore() },
  );
}

/** `${NEST_API_URL}/alerts/<path>` with owner + extra query params applied. */
function alertsUrl(path: string, query: Record<string, string | number | undefined>): string {
  const url = new URL(`${env.NEST_API_URL}/alerts/${path.replace(/^\//, "")}`);
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) url.searchParams.set(key, String(value));
  }
  return url.toString();
}

interface RelayOptions {
  /** Path under `/alerts`, e.g. "rules" or "rules/12". */
  path: string;
  method: "GET" | "POST" | "PATCH" | "DELETE";
  /** Query params — the caller always passes the session-derived owner here. */
  query?: Record<string, string | number | undefined>;
  /** JSON body — likewise carries the session-derived owner, not the client's. */
  body?: unknown;
  /** Route label for server logs. */
  route: string;
}

type UpstreamBody = Record<string, unknown> | null;

/**
 * Call the backend and translate its answer into a client-readable one.
 *
 * Pass-through by design: 400 (schema drift between the shared zod and the
 * backend mirror) and 404 ("rule not found", which the backend also returns for
 * another wallet's rule id, so ownership is never disclosed). The rule-cap
 * refusal is the one reshaped case — the backend's `{error, cap}` becomes
 * `{error, limit}` so the UI has one field to read. Upstream trouble never
 * leaks: 5xx/unreachable → 502, timeout → 504.
 */
export async function relayAlerts(options: RelayOptions): Promise<Response> {
  const { path, method, query, body, route } = options;
  const url = alertsUrl(path, query ?? {});

  let res: Response;
  try {
    res = await fetchUpstream(url, {
      method,
      headers: {
        Accept: "application/json",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...nestApiHeaders(),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      timeoutMs: UPSTREAM_TIMEOUT_MS,
      cache: "no-store",
    });
  } catch (e) {
    if (e instanceof UpstreamTimeoutError) {
      console.warn(`[alerts] ${route} upstream timeout`);
      return Response.json(
        { error: "Alerts service did not respond in time" },
        { status: 504, headers: privateNoStore() },
      );
    }
    console.error(`[alerts] ${route} upstream unreachable`, e);
    return Response.json(
      { error: "Alerts service is unavailable" },
      { status: 502, headers: privateNoStore() },
    );
  }

  let payload: UpstreamBody = null;
  try {
    payload = (await res.json()) as UpstreamBody;
  } catch {
    payload = null;
  }

  if (res.ok) {
    return Response.json(payload ?? {}, { status: res.status, headers: privateNoStore() });
  }

  const upstreamError =
    typeof payload?.error === "string" ? payload.error : "Alerts request failed";

  // Rule cap reached — the single refusal the create UI renders inline.
  if (res.status === 409) {
    const cap = typeof payload?.cap === "number" ? payload.cap : undefined;
    return Response.json(
      { error: upstreamError, ...(cap !== undefined ? { limit: cap } : {}) },
      { status: 409, headers: privateNoStore() },
    );
  }

  if (res.status === 400 || res.status === 404) {
    return Response.json(
      { error: upstreamError },
      { status: res.status, headers: privateNoStore() },
    );
  }

  console.error(`[alerts] ${route} upstream ${res.status}`, upstreamError);
  return Response.json(
    { error: "Alerts service is unavailable" },
    { status: 502, headers: privateNoStore() },
  );
}

/** 400 with zod's flattened detail — one shape across every alerts handler. */
export function invalidBody(details: unknown): Response {
  return Response.json(
    { error: "Invalid parameters", details },
    { status: 400, headers: privateNoStore() },
  );
}

/**
 * Byte ceiling for an alerts mutation body. The largest legitimate one is an
 * inbox read of 500 ids (~4KB); 16KB matches the backend's own
 * `express.json({ limit: "16kb" })` on the alerts router, so the BFF refuses
 * exactly what the service behind it would have refused.
 */
export const ALERTS_MAX_BODY_BYTES = 16 * 1024;

/**
 * Parse a JSON body, answering a clean 400 rather than throwing on garbage —
 * and refusing an oversized one before it is parsed at all.
 *
 * The App Router puts no cap on a request body, so without this a wallet that
 * holds a session could post megabytes and have Next parse every byte before
 * zod ever looks at the shape. Same guard as lib/http/read-json-body: the
 * declared length turns the request away early, and the raw bytes are what is
 * measured — a string's `.length` counts UTF-16 code units, so a multi-byte
 * payload three times over the limit would slip past a `.length` check.
 */
export async function readJsonBody(
  request: Request,
): Promise<{ ok: true; value: unknown } | { ok: false; response: Response }> {
  const tooLarge = {
    ok: false,
    response: Response.json(
      { error: "Request body too large" },
      { status: 413, headers: privateNoStore() },
    ),
  } as const;

  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > ALERTS_MAX_BODY_BYTES) return tooLarge;

  let raw: ArrayBuffer;
  try {
    raw = await request.arrayBuffer();
  } catch {
    return {
      ok: false,
      response: Response.json(
        { error: "Could not read request body" },
        { status: 400, headers: privateNoStore() },
      ),
    };
  }
  if (raw.byteLength > ALERTS_MAX_BODY_BYTES) return tooLarge;

  try {
    return { ok: true, value: JSON.parse(new TextDecoder().decode(raw)) as unknown };
  } catch {
    return {
      ok: false,
      response: Response.json(
        { error: "Malformed JSON body" },
        { status: 400, headers: privateNoStore() },
      ),
    };
  }
}
