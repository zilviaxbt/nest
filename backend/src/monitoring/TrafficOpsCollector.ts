import type {
  OpStats,
  TrafficEvent,
  TrafficEventInput,
  TrafficEventKind,
  TrafficIpStat,
  TrafficOpsMetrics,
  TrafficSource,
  TrafficUaClass,
} from "./types";

/**
 * Fixed-memory, per-second rolling counter over a time window (mirrors the one
 * in {@link Metrics} / {@link SwapOpsCollector}).
 */
class RollingRate {
  private readonly buckets: number[];
  private lastSec: number;

  constructor(private readonly windowSec = 60) {
    this.buckets = new Array<number>(windowSec).fill(0);
    this.lastSec = Math.floor(Date.now() / 1000);
  }

  private advance(nowSec: number): void {
    const elapsed = nowSec - this.lastSec;
    if (elapsed <= 0) return;
    if (elapsed >= this.windowSec) {
      this.buckets.fill(0);
    } else {
      for (let i = 1; i <= elapsed; i++) {
        this.buckets[(this.lastSec + i) % this.windowSec] = 0;
      }
    }
    this.lastSec = nowSec;
  }

  public increment(n = 1): void {
    const nowSec = Math.floor(Date.now() / 1000);
    this.advance(nowSec);
    this.buckets[nowSec % this.windowSec] += n;
  }

  public perMinute(): number {
    const nowSec = Math.floor(Date.now() / 1000);
    this.advance(nowSec);
    const sum = this.buckets.reduce((a, b) => a + b, 0);
    return (sum / this.windowSec) * 60;
  }
}

interface OpAccum {
  count: number;
  errors: number;
  totalMs: number;
}

/** Sliding 60s window of per-IP request counts for top-talker detection. */
class IpWindow {
  private readonly counts = new Map<string, number>();
  private windowStartSec = Math.floor(Date.now() / 1000);
  private total = 0;

  constructor(private readonly windowSec = 60) {}

  private maybeRotate(nowSec: number): void {
    if (nowSec - this.windowStartSec < this.windowSec) return;
    this.counts.clear();
    this.total = 0;
    this.windowStartSec = nowSec;
  }

  public record(ip: string): void {
    const nowSec = Math.floor(Date.now() / 1000);
    this.maybeRotate(nowSec);
    this.counts.set(ip, (this.counts.get(ip) ?? 0) + 1);
    this.total += 1;
  }

  public uniqueCount(): number {
    this.maybeRotate(Math.floor(Date.now() / 1000));
    return this.counts.size;
  }

  public top(n: number): TrafficIpStat[] {
    this.maybeRotate(Math.floor(Date.now() / 1000));
    const total = this.total || 1;
    return [...this.counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, n)
      .map(([ip, count]) => ({
        ip,
        count,
        sharePercent: (count / total) * 100,
      }));
  }

  public topSharePercent(): number {
    const top = this.top(1);
    return top[0]?.sharePercent ?? 0;
  }
}

const RECENT_CAPACITY = 250;
const MAX_LABELS = 200;

/** Overload thresholds used for `pressure` and health alerts. */
export const TRAFFIC_THRESHOLDS = {
  /** Requests/min → elevated pressure. */
  elevatedRpm: 1_500,
  /** Requests/min → high pressure. */
  highRpm: 4_000,
  /** Requests/min → critical (likely attack or viral spike). */
  criticalRpm: 10_000,
  /** Top IP share (%) at elevated volume that suggests flood from one source. */
  topIpWarnShare: 40,
  /** Top IP share (%) that suggests a concentrated attack. */
  topIpCriticalShare: 70,
  /**
   * Min RPM before top-IP share alerts fire. One engaged human browsing the
   * screener sustains 100–200 req/min alone, and on a quiet night they ARE
   * 100% of traffic — the original floor of 60 declared the owner's own
   * browsing a "concentrated attack" (2026-08-25). 600 rpm from one origin
   * (~10 req/s sustained) is where concentration starts meaning flood.
   */
  topIpMinRpm: 600,
  /** 5xx/min that warrants a warn. */
  errors5xxWarnPerMin: 20,
  /** 4xx/min flood (scanning / probing). */
  errors4xxFloodPerMin: 200,
  /** Rate-limit hits/min that indicate we are actively shedding load. */
  rateLimitedWarnPerMin: 30,
} as const;

/**
 * In-memory collector for public website + Nest API traffic.
 *
 * Next.js POSTs sanitized events to the private ingest endpoint; the Nest API
 * records in-process. Aggregates stay allocation-light so ingest remains cheap
 * under flood conditions (labels capped, IP window bounded to 60s).
 */
export class TrafficOpsCollector {
  private readonly requestRate = new RollingRate();
  private readonly errorRate = new RollingRate();
  private readonly error4xxRate = new RollingRate();
  private readonly error5xxRate = new RollingRate();
  private readonly rateLimitedRate = new RollingRate();
  private readonly blockedRate = new RollingRate();

  private readonly ipWindow = new IpWindow();

  private requests = 0;
  private errors4xx = 0;
  private errors5xx = 0;
  private rateLimited = 0;
  private blocked = 0;
  private fromWeb = 0;
  private fromNestApi = 0;
  private responsesWithStatus = 0;
  private lastEventAt: number | null = null;

  private readonly byPath = new Map<string, OpAccum>();
  private readonly bySource = new Map<string, OpAccum>();
  private readonly byUaClass = new Map<string, OpAccum>();
  private readonly recent: TrafficEvent[] = [];

  /** Ingest a batch of events (from HTTP ingest). Never throws. */
  public ingest(events: TrafficEventInput[]): number {
    let accepted = 0;
    for (const raw of events) {
      if (!raw || typeof raw !== "object") continue;
      const evt = this.normalize(raw);
      if (!evt) continue;
      this.record(evt);
      accepted += 1;
    }
    return accepted;
  }

  /** Record one event in-process (Nest API middleware). Never throws. */
  public recordLocal(input: TrafficEventInput): void {
    try {
      const evt = this.normalize(input);
      if (evt) this.record(evt);
    } catch {
      // Observability must never break the request path.
    }
  }

  private normalize(raw: TrafficEventInput): TrafficEvent | null {
    const source = raw.source;
    if (source !== "web" && source !== "nest-api") return null;
    const kind = raw.kind;
    if (kind !== "hit" && kind !== "error" && kind !== "rate_limited" && kind !== "blocked") {
      return null;
    }
    const path = clampLabel(raw.path);
    if (!path) return null;
    const now = Date.now();
    const ts = typeof raw.ts === "number" && Number.isFinite(raw.ts) ? raw.ts : now;
    return {
      ts,
      source,
      kind,
      method: raw.method ? clampLabel(raw.method).toUpperCase().slice(0, 16) : undefined,
      path,
      status: numOrUndef(raw.status),
      durationMs: numOrUndef(raw.durationMs),
      ip: raw.ip ? truncateIp(String(raw.ip)) : undefined,
      uaClass: normalizeUaClass(raw.uaClass),
      bytesIn: numOrUndef(raw.bytesIn),
      message: raw.message ? String(raw.message).slice(0, 240) : undefined,
    };
  }

  private record(evt: TrafficEvent): void {
    this.lastEventAt = Math.max(this.lastEventAt ?? 0, evt.ts);
    this.requests += 1;
    this.requestRate.increment();

    if (evt.source === "web") this.fromWeb += 1;
    else this.fromNestApi += 1;

    const status = evt.status;
    const isError =
      evt.kind === "error" ||
      evt.kind === "rate_limited" ||
      evt.kind === "blocked" ||
      (typeof status === "number" && status >= 400);

    if (evt.kind === "rate_limited" || status === 429) {
      this.rateLimited += 1;
      this.rateLimitedRate.increment();
    }
    if (evt.kind === "blocked") {
      this.blocked += 1;
      this.blockedRate.increment();
    }

    if (typeof status === "number" && status > 0) {
      this.responsesWithStatus += 1;
      if (status >= 500) {
        this.errors5xx += 1;
        this.error5xxRate.increment();
        this.errorRate.increment();
      } else if (status >= 400) {
        this.errors4xx += 1;
        this.error4xxRate.increment();
        this.errorRate.increment();
      }
    } else if (evt.kind === "error") {
      this.errors4xx += 1;
      this.error4xxRate.increment();
      this.errorRate.increment();
    }

    if (evt.ip) {
      this.ipWindow.record(evt.ip);
    }

    this.bumpOp(this.byPath, evt.path, isError, evt.durationMs);
    this.bumpOp(this.bySource, evt.source, isError, evt.durationMs);
    if (evt.uaClass) this.bumpOp(this.byUaClass, evt.uaClass, isError, evt.durationMs);

    // Prefer noteworthy events in the live feed under flood (errors / limits first).
    const noteworthy =
      isError || evt.kind === "rate_limited" || evt.kind === "blocked" || (status != null && status >= 400);
    if (noteworthy || this.recent.length < RECENT_CAPACITY / 2) {
      this.recent.unshift(evt);
      if (this.recent.length > RECENT_CAPACITY) this.recent.length = RECENT_CAPACITY;
    }
  }

  private bumpOp(map: Map<string, OpAccum>, label: string, isError: boolean, durationMs?: number): void {
    let acc = map.get(label);
    if (!acc) {
      if (map.size >= MAX_LABELS) return;
      acc = { count: 0, errors: 0, totalMs: 0 };
      map.set(label, acc);
    }
    acc.count += 1;
    if (isError) acc.errors += 1;
    if (typeof durationMs === "number" && Number.isFinite(durationMs)) acc.totalMs += durationMs;
  }

  public snapshot(): TrafficOpsMetrics {
    const rpm = this.requestRate.perMinute();
    const errors5xxPerMin = this.error5xxRate.perMinute();
    const errors4xxPerMin = this.error4xxRate.perMinute();
    const errorsPerMin = this.errorRate.perMinute();
    const rateLimitedPerMin = this.rateLimitedRate.perMinute();
    const blockedPerMin = this.blockedRate.perMinute();
    const topIpSharePercent = this.ipWindow.topSharePercent();
    const errorRatePercent =
      this.responsesWithStatus > 0
        ? ((this.errors4xx + this.errors5xx) / this.responsesWithStatus) * 100
        : null;

    return {
      connected: this.lastEventAt !== null,
      lastEventAt: this.lastEventAt,
      totals: {
        requests: this.requests,
        errors4xx: this.errors4xx,
        errors5xx: this.errors5xx,
        rateLimited: this.rateLimited,
        blocked: this.blocked,
        fromWeb: this.fromWeb,
        fromNestApi: this.fromNestApi,
      },
      rates: {
        requestsPerMin: rpm,
        errorsPerMin,
        errors4xxPerMin,
        errors5xxPerMin,
        rateLimitedPerMin,
        blockedPerMin,
        uniqueIpsPerMin: this.ipWindow.uniqueCount(),
      },
      topIpSharePercent,
      errorRatePercent,
      pressure: classifyPressure(rpm, topIpSharePercent, errors5xxPerMin, rateLimitedPerMin, blockedPerMin),
      byPath: rollupOps(this.byPath),
      bySource: rollupOps(this.bySource),
      byUaClass: rollupOps(this.byUaClass),
      topIps: this.ipWindow.top(10),
      recent: this.recent.slice(0, 100),
    };
  }
}

function classifyPressure(
  rpm: number,
  topIpShare: number,
  err5xx: number,
  rl: number,
  blocked: number,
): TrafficOpsMetrics["pressure"] {
  const t = TRAFFIC_THRESHOLDS;
  if (
    rpm >= t.criticalRpm ||
    (rpm >= t.topIpMinRpm && topIpShare >= t.topIpCriticalShare) ||
    blocked >= 50
  ) {
    return "critical";
  }
  if (rpm >= t.highRpm || err5xx >= t.errors5xxWarnPerMin * 2 || rl >= t.rateLimitedWarnPerMin * 2) {
    return "high";
  }
  if (
    rpm >= t.elevatedRpm ||
    (rpm >= t.topIpMinRpm && topIpShare >= t.topIpWarnShare) ||
    err5xx >= t.errors5xxWarnPerMin ||
    rl >= t.rateLimitedWarnPerMin
  ) {
    return "elevated";
  }
  return "normal";
}

function rollupOps(map: Map<string, OpAccum>): OpStats[] {
  return [...map.entries()]
    .map(([label, a]) => ({
      label,
      count: a.count,
      errors: a.errors,
      avgMs: a.count > 0 ? a.totalMs / a.count : 0,
    }))
    .sort((a, b) => b.count - a.count);
}

function clampLabel(v: unknown): string {
  return String(v ?? "").slice(0, 120);
}

function numOrUndef(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function normalizeUaClass(v: unknown): TrafficUaClass | undefined {
  if (v === "browser" || v === "bot" || v === "script" || v === "unknown") return v;
  return undefined;
}

/** Mask the last IPv4 octet / trim IPv6 so ops can act without storing full IPs. */
export function truncateIp(ip: string): string {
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

export function isTrafficEventKind(v: unknown): v is TrafficEventKind {
  return v === "hit" || v === "error" || v === "rate_limited" || v === "blocked";
}

export function isTrafficSource(v: unknown): v is TrafficSource {
  return v === "web" || v === "nest-api";
}
