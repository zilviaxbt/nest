export type SwapErrorCode =
  | "SWAP_DISABLED"
  | "UNSUPPORTED_CHAIN"
  | "UNSUPPORTED_ROUTE"
  | "INVALID_TOKEN"
  | "INVALID_AMOUNT"
  | "INVALID_SLIPPAGE"
  | "NO_ROUTE"
  | "INSUFFICIENT_BALANCE"
  | "INSUFFICIENT_GAS"
  | "APPROVAL_REQUIRED"
  | "QUOTE_EXPIRED"
  | "QUOTE_MISMATCH"
  | "QUOTE_ALREADY_USED"
  | "QUOTE_NOT_FOUND"
  | "WALLET_MISMATCH"
  | "NETWORK_MISMATCH"
  | "USER_REJECTED"
  | "PROVIDER_RATE_LIMITED"
  | "PROVIDER_UNAVAILABLE"
  | "SIMULATION_FAILED"
  | "TRANSACTION_REVERTED"
  | "ORDER_FAILED"
  | "PLAN_FAILED"
  | "BRIDGE_DELAYED"
  | "VALIDATION_ERROR"
  | "INTERNAL_ERROR";

interface SwapErrorOptions {
  /** HTTP status to return to the client. */
  httpStatus?: number;
  retryable?: boolean;
  /** True when the client must show an acknowledgement before retrying. */
  requiresAcknowledgement?: boolean;
  /** Preserved for structured logging; never returned raw to the client. */
  cause?: unknown;
  /** Extra structured detail for diagnostics (never leaked to client). */
  detail?: Record<string, unknown>;
}

const DEFAULT_HTTP_STATUS: Partial<Record<SwapErrorCode, number>> = {
  SWAP_DISABLED: 503,
  UNSUPPORTED_CHAIN: 400,
  UNSUPPORTED_ROUTE: 400,
  INVALID_TOKEN: 400,
  INVALID_AMOUNT: 400,
  INVALID_SLIPPAGE: 400,
  NO_ROUTE: 422,
  INSUFFICIENT_BALANCE: 422,
  INSUFFICIENT_GAS: 422,
  APPROVAL_REQUIRED: 409,
  QUOTE_EXPIRED: 409,
  QUOTE_MISMATCH: 409,
  QUOTE_ALREADY_USED: 409,
  QUOTE_NOT_FOUND: 404,
  WALLET_MISMATCH: 403,
  NETWORK_MISMATCH: 409,
  USER_REJECTED: 400,
  PROVIDER_RATE_LIMITED: 429,
  PROVIDER_UNAVAILABLE: 503,
  SIMULATION_FAILED: 422,
  TRANSACTION_REVERTED: 422,
  ORDER_FAILED: 422,
  PLAN_FAILED: 422,
  BRIDGE_DELAYED: 202,
  VALIDATION_ERROR: 400,
  INTERNAL_ERROR: 500,
};

const RETRYABLE_CODES: ReadonlySet<SwapErrorCode> = new Set([
  "PROVIDER_RATE_LIMITED",
  "PROVIDER_UNAVAILABLE",
  "NO_ROUTE",
  "BRIDGE_DELAYED",
]);

/**
 * Domain error carrying a stable machine code, a user-safe message, and
 * diagnostics that must never reach the client.
 */
export class SwapError extends Error {
  readonly code: SwapErrorCode;
  readonly httpStatus: number;
  readonly retryable: boolean;
  readonly requiresAcknowledgement: boolean;
  readonly detail?: Record<string, unknown>;

  constructor(code: SwapErrorCode, message: string, options: SwapErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "SwapError";
    this.code = code;
    this.httpStatus = options.httpStatus ?? DEFAULT_HTTP_STATUS[code] ?? 500;
    this.retryable = options.retryable ?? RETRYABLE_CODES.has(code);
    this.requiresAcknowledgement = options.requiresAcknowledgement ?? false;
    this.detail = options.detail;
  }
}

export function isSwapError(e: unknown): e is SwapError {
  // Duck-typed rather than a bare `instanceof`: in dev, bundlers (Turbopack)
  // can load this module as multiple instances across route bundles, so an
  // error thrown from one instance would fail `instanceof` against another.
  if (e instanceof SwapError) return true;
  return (
    typeof e === "object" &&
    e !== null &&
    (e as { name?: unknown }).name === "SwapError" &&
    typeof (e as { code?: unknown }).code === "string" &&
    typeof (e as { httpStatus?: unknown }).httpStatus === "number"
  );
}
