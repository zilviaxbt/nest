/**
 * Shared secret for the Nest backend's optional API gate (`API_AUTH_TOKEN` there,
 * `x-nest-api-token` on the wire — see backend/src/api/ApiServer.ts).
 *
 * An unset NEST_API_TOKEN is the supported default: no header is sent, the
 * backend's gate is off, and requests reach it unauthenticated exactly as they
 * did before. Because of that, the web app must hold the token BEFORE the
 * backend is given one, or the backend answers 401 to everything.
 *
 * Server-only. Every caller must be a server-side fetch: the browser could not
 * read the value anyway (NEST_API_TOKEN is not NEXT_PUBLIC_), and a bundle that
 * could would be worse than running with no gate at all.
 */
import { env } from "@/lib/env";

export function nestApiHeaders(): Record<string, string> {
  return env.NEST_API_TOKEN ? { "x-nest-api-token": env.NEST_API_TOKEN } : {};
}
