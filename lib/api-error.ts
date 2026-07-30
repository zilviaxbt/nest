/**
 * Standardised JSON error response for API routes.
 *
 * 5xx responses never leak internal exception messages to clients.
 * 4xx may include a short controlled message from our thrown domain errors.
 */

export function apiError(e: unknown, status = 500): Response {
  const correlationId = crypto.randomUUID();
  const detail = e instanceof Error ? e.message : String(e);

  console.error(`[api-error ${correlationId}]`, e);

  const error =
    status >= 500
      ? "Server error"
      : status === 429
        ? "Too many requests"
        : safeClientMessage(detail);

  return Response.json({ error, correlationId }, { status });
}

/** Cap length and strip obvious internal leakage from 4xx messages. */
function safeClientMessage(message: string): string {
  const trimmed = message.trim();
  if (!trimmed) return "Bad request";
  if (/ECONNREFUSED|ENOTFOUND|ETIMEDOUT|redis|postgres|sqlite|stack|at\s+\S+\s+\(/i.test(trimmed)) {
    return "Bad request";
  }
  return trimmed.length > 200 ? `${trimmed.slice(0, 200)}…` : trimmed;
}
