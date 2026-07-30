import { reportUniswapCall } from "../../observability/ops-reporter";
import { SwapError } from "../../domain/errors";
import { upstreamError } from "./uniswap-errors";

export interface UniswapClientOptions {
  apiKey?: string;
  baseUrl: string;
  universalRouterVersion: string;
  timeoutMs: number;
  /** Injectable for tests. Defaults to global fetch. */
  fetchImpl?: typeof fetch;
}

interface RequestOptions {
  /** Extra headers, e.g. x-erc20eth-enabled. */
  headers?: Record<string, string>;
  /** Whether the request may be safely retried on 429/5xx (idempotent reads/quotes only). */
  retryable?: boolean;
  correlationId?: string;
  signal?: AbortSignal;
}

const MAX_RETRIES = 2;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Minimal, safe HTTP client for the Uniswap Trading API.
 *
 * - Injects the server-only API key (never logged in full).
 * - Enforces an upstream timeout.
 * - Retries only explicitly-idempotent requests with bounded backoff.
 * - Never retries order/plan submission (non-idempotent, funds-moving) calls.
 * - Emits one Nest Ops `upstream_call` event per HTTP attempt (incl. retries).
 */
export class UniswapClient {
  private readonly apiKey?: string;
  private readonly baseUrl: string;
  private readonly routerVersion: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: UniswapClientOptions) {
    this.apiKey = opts.apiKey;
    this.baseUrl = opts.baseUrl;
    this.routerVersion = opts.universalRouterVersion;
    this.timeoutMs = opts.timeoutMs;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  hasApiKey(): boolean {
    return Boolean(this.apiKey);
  }

  async post<T>(path: string, body: unknown, opts: RequestOptions = {}): Promise<T> {
    return this.request<T>("POST", path, body, opts);
  }

  async patch<T>(path: string, body: unknown, opts: RequestOptions = {}): Promise<T> {
    return this.request<T>("PATCH", path, body, opts);
  }

  async get<T>(path: string, opts: RequestOptions = {}): Promise<T> {
    return this.request<T>("GET", path, undefined, { retryable: true, ...opts });
  }

  private buildHeaders(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
      "x-universal-router-version": this.routerVersion,
      ...extra,
    };
    if (this.apiKey) headers["x-api-key"] = this.apiKey;
    return headers;
  }

  private observeCall(
    method: string,
    path: string,
    startedAt: number,
    opts: RequestOptions,
    status?: number
  ): void {
    try {
      reportUniswapCall({
        method,
        path,
        status,
        durationMs: Date.now() - startedAt,
        correlationId: opts.correlationId,
      });
    } catch {
      // Observability must never break swaps.
    }
  }

  private async request<T>(
    method: string,
    path: string,
    body: unknown,
    opts: RequestOptions
  ): Promise<T> {
    if (!this.apiKey) {
      throw new SwapError("PROVIDER_UNAVAILABLE", "Swap provider is not configured.", {
        detail: { reason: "missing UNISWAP_API_KEY" },
      });
    }

    const url = `${this.baseUrl}${path}`;
    const maxAttempts = opts.retryable ? MAX_RETRIES + 1 : 1;
    let lastError: unknown;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      // Chain any caller-provided signal.
      const onAbort = () => controller.abort();
      opts.signal?.addEventListener("abort", onAbort);
      const startedAt = Date.now();
      try {
        const res = await this.fetchImpl(url, {
          method,
          headers: this.buildHeaders(opts.headers),
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: controller.signal,
        });

        if (res.ok) {
          this.observeCall(method, path, startedAt, opts, res.status);
          return (await res.json()) as T;
        }

        this.observeCall(method, path, startedAt, opts, res.status);
        const errorBody = await this.safeJson(res);
        // Retry only on rate limit / transient upstream errors, and only if allowed.
        if (opts.retryable && (res.status === 429 || res.status >= 500) && attempt < maxAttempts - 1) {
          lastError = upstreamError(res.status, errorBody, opts.correlationId);
          await sleep(2 ** attempt * 250);
          continue;
        }
        throw upstreamError(res.status, errorBody, opts.correlationId);
      } catch (e) {
        if (e instanceof SwapError) {
          lastError = e;
          // Status already observed when we got an HTTP response.
          if (!e.retryable || attempt >= maxAttempts - 1) throw e;
          await sleep(2 ** attempt * 250);
          continue;
        }
        // AbortError / network error — no HTTP status to attach.
        this.observeCall(method, path, startedAt, opts, undefined);
        const isAbort = e instanceof Error && e.name === "AbortError";
        lastError = new SwapError(
          "PROVIDER_UNAVAILABLE",
          isAbort ? "The swap provider timed out." : "Could not reach the swap provider.",
          { retryable: true, cause: e, detail: { correlationId: opts.correlationId } }
        );
        if (attempt < maxAttempts - 1 && opts.retryable) {
          await sleep(2 ** attempt * 250);
          continue;
        }
        throw lastError;
      } finally {
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
      }
    }

    throw lastError instanceof SwapError
      ? lastError
      : new SwapError("PROVIDER_UNAVAILABLE", "The swap provider is unavailable.");
  }

  private async safeJson(res: Response): Promise<unknown> {
    try {
      return await res.json();
    } catch {
      return { message: res.statusText };
    }
  }
}
