/**
 * Ships website traffic observations to the Nest Ops monitoring dashboard.
 *
 * Next.js middleware (and optional route helpers) run in a separate process from
 * the analytics backend. This reporter batches sanitized events and POSTs them
 * to the backend's private ingest endpoint so operators can watch request volume,
 * top talkers, and flood signals in real time.
 *
 * Design constraints (same as swap ops-reporter):
 *   - Never block or throw into a request path.
 *   - Batch aggressively; drop oldest under backlog.
 *   - Circuit-break when the monitor is unreachable.
 *
 * Edge-safe (Next.js middleware): uses fetch + setTimeout only.
 * Server-only — do not import from browser bundles.
 */

export type TrafficSource = "web" | "nest-api";
export type TrafficEventKind = "hit" | "error" | "rate_limited" | "blocked";
export type TrafficUaClass = "browser" | "bot" | "script" | "unknown";

export interface TrafficOpsEvent {
  ts?: number;
  source: TrafficSource;
  kind: TrafficEventKind;
  method?: string;
  path: string;
  status?: number;
  durationMs?: number;
  ip?: string;
  uaClass?: TrafficUaClass;
  bytesIn?: number;
  message?: string;
}

const DEFAULT_URL = "http://127.0.0.1:9090";
const FLUSH_DELAY_MS = 500;
const MAX_BATCH = 150;
const MAX_QUEUE = 4000;
const REQUEST_TIMEOUT_MS = 2500;
const BREAKER_THRESHOLD = 5;
const BREAKER_COOLDOWN_MS = 30_000;

function readConfig(): { enabled: boolean; url: string; token?: string } {
  const flag = (process.env.NEST_OPS_MONITORING ?? "").trim().toLowerCase();
  const disabled = flag === "0" || flag === "false" || flag === "off" || flag === "no";
  const base = (process.env.NEST_OPS_INGEST_URL ?? DEFAULT_URL).trim().replace(/\/$/, "");
  const token = process.env.NEST_OPS_INGEST_TOKEN?.trim() || undefined;
  return { enabled: !disabled && base.length > 0, url: base + "/ingest/traffic-events", token };
}

/** Mask last IPv4 octet / trim IPv6 — never ship full client IPs. */
export function truncateClientIp(ip: string): string {
  const cleaned = ip.trim().slice(0, 64);
  if (cleaned.includes(".")) {
    const parts = cleaned.split(".");
    if (parts.length === 4) return `${parts[0]}.${parts[1]}.${parts[2]}.x`;
  }
  if (cleaned.includes(":")) {
    const parts = cleaned.split(":");
    return parts.slice(0, 4).join(":") + ":…";
  }
  return cleaned.slice(0, 32);
}

export function classifyUserAgent(ua: string | null | undefined): TrafficUaClass {
  if (!ua) return "unknown";
  const s = ua.toLowerCase();
  if (
    /bot|crawl|spider|slurp|bingpreview|facebookexternalhit|embedly|quora|redditbot|pinterest|linkedinbot|twitterbot|whatsapp|telegram|discord|preview|semrush|ahrefs|bytespider|gptbot|claude|anthropic|chatgpt/i.test(
      s,
    )
  ) {
    return "bot";
  }
  if (/curl|wget|python-requests|go-http|httpclient|okhttp|java\/|libwww|scrapy|postman|insomnia|axios\//i.test(s)) {
    return "script";
  }
  if (/mozilla|chrome|safari|firefox|edg\/|opera|mobile|iphone|android/i.test(s)) {
    return "browser";
  }
  return "unknown";
}

/**
 * Collapse dynamic segments so `/api/token/0xabc` and `/api/token/0xdef` share
 * one label (avoids metric cardinality explosion under enumeration attacks).
 */
export function normalizeTrafficPath(pathname: string): string {
  let p = pathname.split("?")[0] || "/";
  if (p.length > 120) p = p.slice(0, 120);
  p = p
    .replace(/0x[a-fA-F0-9]{8,}/g, ":address")
    .replace(/\/\d{6,}/g, "/:id")
    .replace(
      /\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
      "/:uuid",
    )
    .replace(/\/[A-Za-z0-9_-]{32,}/g, "/:id");
  return p || "/";
}

class TrafficReporter {
  private readonly config = readConfig();
  private queue: TrafficOpsEvent[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private consecutiveFailures = 0;
  private breakerUntil = 0;

  report(event: TrafficOpsEvent): void {
    if (!this.config.enabled) return;
    try {
      const sanitized: TrafficOpsEvent = {
        ts: event.ts ?? Date.now(),
        source: event.source,
        kind: event.kind,
        method: event.method,
        path: event.path.slice(0, 120),
        status: event.status,
        durationMs: event.durationMs,
        ip: event.ip ? truncateClientIp(event.ip) : undefined,
        uaClass: event.uaClass,
        bytesIn: event.bytesIn,
        message: event.message ? event.message.slice(0, 240) : undefined,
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
      // Never let observability break a request.
    }
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush();
    }, FLUSH_DELAY_MS);
    // Edge runtimes may not support unref.
    const t = this.flushTimer as { unref?: () => void };
    t.unref?.();
  }

  private async flush(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (!this.queue.length) return;
    if (Date.now() < this.breakerUntil) {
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
      if (this.queue.length) this.scheduleFlush();
    } catch {
      this.consecutiveFailures += 1;
      if (this.consecutiveFailures >= BREAKER_THRESHOLD) {
        this.breakerUntil = Date.now() + BREAKER_COOLDOWN_MS;
        this.consecutiveFailures = 0;
      }
    } finally {
      clearTimeout(timeout);
    }
  }
}

const GLOBAL_KEY = "__nestTrafficReporter__";
type GlobalWithReporter = typeof globalThis & { [GLOBAL_KEY]?: TrafficReporter };
const g = globalThis as GlobalWithReporter;
const reporter: TrafficReporter = (g[GLOBAL_KEY] ??= new TrafficReporter());

/** Fire-and-forget: record one traffic event for Nest Ops. */
export function reportTrafficEvent(event: TrafficOpsEvent): void {
  reporter.report(event);
}
