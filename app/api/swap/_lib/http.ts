import type { NextRequest } from "next/server";
import { isSwapError } from "@/swap";
import type { SwapErrorBody } from "@/lib/swap/types";
import { rateLimit as sharedRateLimit } from "@/lib/rate-limit";
import { swapLogger } from "@/swap/observability/logger";
import { reportSwapEvent } from "@/swap/observability/ops-reporter";

/** Re-export shared limiter for any callers that still import from this module. */
export { rateLimit } from "@/lib/rate-limit";
/**
 * Re-export the shared resolver so swap buckets key off the same IP as the rest
 * of the app and honour the same trusted-proxy configuration.
 */
export { getClientIp } from "@/lib/http/client-ip";

export function newCorrelationId(): string {
  return crypto.randomUUID();
}

/** Context passed by route handlers so Nest Ops can attribute swap events. */
export interface SwapOpsContext {
  /** Pipeline stage, e.g. "quote" | "execute" | "approval" | "plan_advance". */
  stage: string;
  /** API route path, e.g. "/api/swap/quote". */
  route?: string;
  walletAddress?: string;
  /** Handler start time (ms) — used to derive durationMs. */
  startedAt?: number;
  routeKind?: string;
  provider?: string;
}

function durationFrom(ctx?: SwapOpsContext): number | undefined {
  return ctx?.startedAt ? Date.now() - ctx.startedAt : undefined;
}

/** Record a swap attempt as it enters a handler (before rate-limit checks). */
export function reportSwapAttempt(correlationId: string, ctx: SwapOpsContext): void {
  reportSwapEvent({
    kind: "attempt",
    stage: ctx.stage,
    route: ctx.route,
    correlationId,
    walletAddress: ctx.walletAddress,
  });
}

/** Record a successful swap outcome. */
export function reportSwapSuccess(correlationId: string, ctx: SwapOpsContext): void {
  reportSwapEvent({
    kind: "success",
    stage: ctx.stage,
    route: ctx.route,
    correlationId,
    walletAddress: ctx.walletAddress,
    durationMs: durationFrom(ctx),
    routeKind: ctx.routeKind,
    provider: ctx.provider,
  });
}

/** Convert any thrown error into a sanitized structured swap error response. */
export function respondError(e: unknown, correlationId: string, ctx?: SwapOpsContext): Response {
  if (isSwapError(e)) {
    // Diagnostics stay server-side; only the safe fields are returned.
    swapLogger.warn("swap.error", {
      correlationId,
      code: e.code,
      upstreamStatus: e.httpStatus,
      detail: e.detail,
    });

    const isRateLimit = e.code === "PROVIDER_RATE_LIMITED";
    const limiter = (e.detail?.limiter as "nest-api" | "uniswap" | undefined) ?? "uniswap";
    const upstreamStatus = typeof e.detail?.upstreamStatus === "number" ? e.detail.upstreamStatus : undefined;
    reportSwapEvent({
      kind: isRateLimit ? "rate_limited" : "failure",
      stage: ctx?.stage ?? "unknown",
      route: ctx?.route,
      code: e.code,
      httpStatus: e.httpStatus,
      upstreamStatus,
      limiter: isRateLimit ? limiter : undefined,
      correlationId,
      durationMs: durationFrom(ctx),
      walletAddress: ctx?.walletAddress,
      message: e.message,
    });

    const body: SwapErrorBody = {
      error: e.message,
      code: e.code,
      retryable: e.retryable,
      correlationId,
      requiresAcknowledgement: e.requiresAcknowledgement || undefined,
    };
    return Response.json(body, { status: e.httpStatus });
  }

  swapLogger.error("swap.unhandled", {
    correlationId,
    code: e instanceof Error ? e.name : "unknown",
    message: e instanceof Error ? e.message : String(e),
  });

  reportSwapEvent({
    kind: "failure",
    stage: ctx?.stage ?? "unknown",
    route: ctx?.route,
    code: "INTERNAL_ERROR",
    httpStatus: 500,
    correlationId,
    durationMs: durationFrom(ctx),
    walletAddress: ctx?.walletAddress,
    message: e instanceof Error ? e.message : String(e),
  });

  const body: SwapErrorBody = {
    error: "An unexpected error occurred.",
    code: "INTERNAL_ERROR",
    retryable: false,
    correlationId,
  };
  return Response.json(body, { status: 500 });
}

/** Swap endpoints: deny when Redis is configured but unreachable in production. */
export async function swapRateLimit(key: string, limit: number, windowMs: number): Promise<boolean> {
  return sharedRateLimit(key, limit, windowMs, {
    onRedisFailure: process.env.NODE_ENV === "production" ? "fail-closed" : "fail-open",
  });
}

const MAX_BODY_BYTES = 8 * 1024;

/** Parse a JSON body with a size guard. */
export async function parseJsonBody<T = unknown>(req: NextRequest): Promise<T> {
  // Measured on the raw bytes: a string's length counts UTF-16 code units, so a
  // multi-byte payload three times over the limit would pass a `.length` check.
  const raw = await req.arrayBuffer();
  if (raw.byteLength > MAX_BODY_BYTES) {
    throw new Error("Request body too large");
  }
  return JSON.parse(new TextDecoder().decode(raw)) as T;
}
