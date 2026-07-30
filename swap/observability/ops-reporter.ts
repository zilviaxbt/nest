/**
 * Ships swap-widget events to the Nest Ops monitoring dashboard.
 *
 * The swap API runs in the Next.js process; Nest Ops runs in the separate
 * analytics backend. This reporter batches sanitized events and POSTs them to
 * the backend's private ingest endpoint so operators can watch swap health
 * (attempts, successes, failures, rate limits) live under load.
 *
 * Design constraints:
 *   - Never block or throw into a request path. All failures are swallowed.
 *   - Batch aggressively — one POST for many events — so thousands of swaps/min
 *     don't turn into thousands of HTTP calls.
 *   - Degrade silently when unconfigured or when the backend is unreachable
 *     (a circuit breaker stops hammering a dead endpoint).
 *
 * Server-only. Do not import from browser bundles.
 */

import { truncateAddress } from "./logger";

export type SwapOpsEventKind =
  | "attempt"
  | "success"
  | "failure"
  | "rate_limited"
  | "upstream_call";
export type SwapOpsLimiter = "nest-api" | "uniswap";

export interface SwapOpsEvent {
  ts?: number;
  kind: SwapOpsEventKind;
  stage: string;
  route?: string;
  code?: string;
  httpStatus?: number;
  upstreamStatus?: number;
  limiter?: SwapOpsLimiter;
  provider?: string;
  routeKind?: string;
  correlationId?: string;
  durationMs?: number;
  walletAddress?: string;
  message?: string;
  /** Normalized Uniswap path (upstream_call), e.g. "/quote". */
  upstreamPath?: string;
  /** HTTP method for upstream_call. */
  upstreamMethod?: string;
}

const DEFAULT_URL = "http://127.0.0.1:9090";
const FLUSH_DELAY_MS = 800;
const MAX_BATCH = 100;
const MAX_QUEUE = 2000;
const REQUEST_TIMEOUT_MS = 2500;
/** After this many consecutive failures, pause sends for a cool-down. */
const BREAKER_THRESHOLD = 5;
const BREAKER_COOLDOWN_MS = 30_000;

function readConfig(): { enabled: boolean; url: string; token?: string } {
  const flag = (process.env.NEST_OPS_MONITORING ?? "").trim().toLowerCase();
  const disabled = flag === "0" || flag === "false" || flag === "off" || flag === "no";
  const base = (process.env.NEST_OPS_INGEST_URL ?? DEFAULT_URL).trim().replace(/\/$/, "");
  const token = process.env.NEST_OPS_INGEST_TOKEN?.trim() || undefined;
  return { enabled: !disabled && base.length > 0, url: base + "/ingest/swap-events", token };
}

class OpsReporter {
  private readonly config = readConfig();
  private queue: SwapOpsEvent[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private consecutiveFailures = 0;
  private breakerUntil = 0;

  report(event: SwapOpsEvent): void {
    if (!this.config.enabled) return;
    try {
      const sanitized: SwapOpsEvent = {
        ts: event.ts ?? Date.now(),
        kind: event.kind,
        stage: event.stage,
        route: event.route,
        code: event.code,
        httpStatus: event.httpStatus,
        upstreamStatus: event.upstreamStatus,
        limiter: event.limiter,
        provider: event.provider,
        routeKind: event.routeKind,
        correlationId: event.correlationId,
        durationMs: event.durationMs,
        // Defense in depth: truncate here even though callers should pass short forms.
        walletAddress: truncateAddress(event.walletAddress),
        message: event.message,
        upstreamPath: event.upstreamPath,
        upstreamMethod: event.upstreamMethod,
      };
      this.queue.push(sanitized);
      if (this.queue.length > MAX_QUEUE) {
        this.queue.splice(0, this.queue.length - MAX_QUEUE);
      }
      if (this.queue.length >= MAX_BATCH) {
        void this.flush();
      } else {
        this.scheduleFlush();
      }
    } catch {
      // Never let observability break a swap.
    }
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush();
    }, FLUSH_DELAY_MS);
    this.flushTimer.unref?.();
  }

  private async flush(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (!this.queue.length) return;
    if (Date.now() < this.breakerUntil) {
      // Circuit open: drop the backlog rather than grow memory while the
      // monitor is unreachable. Rates recover automatically once it's back.
      if (this.queue.length > MAX_BATCH) this.queue = this.queue.slice(-MAX_BATCH);
      return;
    }

    const batch = this.queue.splice(0, MAX_BATCH);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (this.config.token) headers["x-nest-ops-token"] = this.config.token;
      const res = await fetch(this.config.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ events: batch }),
        signal: controller.signal,
      });
      if (!res.ok) throw new Error("HTTP " + res.status);
      this.consecutiveFailures = 0;
      // Drain any remaining backlog promptly.
      if (this.queue.length) this.scheduleFlush();
    } catch {
      this.consecutiveFailures += 1;
      if (this.consecutiveFailures >= BREAKER_THRESHOLD) {
        this.breakerUntil = Date.now() + BREAKER_COOLDOWN_MS;
        this.consecutiveFailures = 0;
      }
      // Batch is dropped on failure — we prioritize the request path over
      // guaranteed delivery of best-effort telemetry.
    } finally {
      clearTimeout(timeout);
    }
  }
}

/**
 * Singleton across hot reloads / route bundles. Kept on globalThis so the queue
 * and circuit-breaker state survive Next.js module re-evaluation in dev.
 */
const GLOBAL_KEY = "__nestOpsReporter__";
type GlobalWithReporter = typeof globalThis & { [GLOBAL_KEY]?: OpsReporter };
const g = globalThis as GlobalWithReporter;
const reporter: OpsReporter = (g[GLOBAL_KEY] ??= new OpsReporter());

/** Fire-and-forget: record one swap-ops event for the Nest Ops dashboard. */
export function reportSwapEvent(event: SwapOpsEvent): void {
  reporter.report(event);
}

/**
 * Normalize a Uniswap Trading API path for ops rollups (strip query + ids).
 * Examples: `/plan/abc` → `/plan/:id`, `/swaps?txHashes=0x…` → `/swaps`.
 */
export function normalizeUniswapPath(path: string): string {
  const bare = path.split("?")[0] || path;
  if (bare.startsWith("/plan/")) return "/plan/:id";
  if (bare.startsWith("/orders")) return "/orders";
  if (bare.startsWith("/swaps")) return "/swaps";
  return bare.slice(0, 80);
}

/** Fire-and-forget: one HTTP call against the Uniswap Trading API. */
export function reportUniswapCall(input: {
  method: string;
  path: string;
  status?: number;
  durationMs: number;
  correlationId?: string;
  error?: boolean;
}): void {
  const path = normalizeUniswapPath(input.path);
  const status = input.status;
  const rateLimited = status === 429 || status === 419;
  const ok = typeof status === "number" && status >= 200 && status < 300;
  reportSwapEvent({
    kind: "upstream_call",
    stage: "upstream",
    provider: "uniswap",
    upstreamMethod: input.method.toUpperCase(),
    upstreamPath: path,
    upstreamStatus: status,
    durationMs: input.durationMs,
    correlationId: input.correlationId,
    message: rateLimited
      ? `${input.method.toUpperCase()} ${path} rate-limited`
      : ok
        ? `${input.method.toUpperCase()} ${path}`
        : `${input.method.toUpperCase()} ${path} failed`,
  });
}
