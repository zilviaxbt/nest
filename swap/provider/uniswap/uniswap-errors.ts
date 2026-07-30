import { SwapError, type SwapErrorCode } from "../../domain/errors";

/** Map an upstream HTTP status to a normalized Nest swap error code. */
export function mapHttpStatusToCode(status: number): SwapErrorCode {
  if (status === 400) return "VALIDATION_ERROR";
  if (status === 401 || status === 403) return "PROVIDER_UNAVAILABLE";
  if (status === 404) return "NO_ROUTE";
  if (status === 429) return "PROVIDER_RATE_LIMITED";
  if (status >= 500) return "PROVIDER_UNAVAILABLE";
  return "PROVIDER_UNAVAILABLE";
}

/**
 * Turn a raw upstream error body into a SwapError with a user-safe message.
 * The upstream `message`/`error` may contain "no quotes available" which we map
 * to NO_ROUTE for a clearer UX.
 */
export function upstreamError(
  status: number,
  body: unknown,
  correlationId?: string
): SwapError {
  const parsed =
    body && typeof body === "object"
      ? (body as { error?: string; message?: string; detail?: string })
      : {};
  const rawMessage = parsed.message ?? parsed.error ?? parsed.detail ?? "";
  const lower = rawMessage.toLowerCase();

  let code = mapHttpStatusToCode(status);
  if (/no quotes? available|no route|insufficient liquidity/.test(lower)) {
    code = "NO_ROUTE";
  }

  const userMessage =
    code === "NO_ROUTE"
      ? "No route available for this trade right now."
      : code === "PROVIDER_RATE_LIMITED"
        ? "The swap provider is rate limiting requests. Please retry shortly."
        : code === "VALIDATION_ERROR"
          ? "The swap request was rejected by the provider."
          : "The swap provider is temporarily unavailable.";

  return new SwapError(code, userMessage, {
    detail: { upstreamStatus: status, upstreamMessage: rawMessage, correlationId },
  });
}
