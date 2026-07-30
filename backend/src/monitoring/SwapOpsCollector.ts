import type {
  OpStats,
  SwapCodeStat,
  SwapOpsEvent,
  SwapOpsEventInput,
  SwapOpsMetrics,
} from "./types";

/**
 * Fixed-memory, per-second rolling counter over a time window (mirrors the one
 * in {@link Metrics}). Summing the window and scaling gives a smooth per-minute
 * rate no matter how bursty the ingest is.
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

  /** Average calls per second across the window. */
  public perSecond(): number {
    return this.perMinute() / 60;
  }

  /** Highest single-second bucket currently in the window. */
  public peakPerSecond(): number {
    const nowSec = Math.floor(Date.now() / 1000);
    this.advance(nowSec);
    return this.buckets.reduce((a, b) => (b > a ? b : a), 0);
  }
}

interface OpAccum {
  count: number;
  errors: number;
  totalMs: number;
}

/** Newest-first ring buffer of the most recent swap events for the live feed. */
const RECENT_CAPACITY = 250;
const RECENT_UPSTREAM_CAPACITY = 200;
/** Cap distinct route/stage labels so a hostile sender can't blow up memory. */
const MAX_LABELS = 200;
const MAX_CODES = 100;

export interface SwapOpsCollectorOptions {
  /**
   * Uniswap Trading API RPS budget shown on the dashboard gauge.
   * 0 = uncapped (no budget %).
   */
  uniswapApiRpsLimit?: number;
}

/**
 * In-memory collector for swap-widget operations pushed from the public web app.
 *
 * The swap widget runs in a separate process (Next.js) from this analytics
 * backend, so it POSTs sanitized events to the private ingest endpoint; this
 * collector aggregates them into rolling rates, per-code/route/stage rollups,
 * and a bounded live feed that the Nest Ops dashboard renders.
 *
 * Everything is O(1) per event and allocation-light so ingest stays cheap even
 * at thousands of swaps/min.
 */
export class SwapOpsCollector {
  private readonly attemptRate = new RollingRate();
  private readonly successRate = new RollingRate();
  private readonly failureRate = new RollingRate();
  private readonly rateLimitedRate = new RollingRate();
  private readonly upstreamCallRate = new RollingRate();

  private attempts = 0;
  private successes = 0;
  private failures = 0;
  private rateLimited = 0;
  private rateLimitedNestApi = 0;
  private rateLimitedUniswap = 0;
  private lastEventAt: number | null = null;

  private upstreamTotal = 0;
  private upstreamOk = 0;
  private upstreamRateLimited = 0;
  private upstreamError = 0;
  private upstreamLatencyTotalMs = 0;

  private readonly byCode = new Map<string, number>();
  private readonly byStage = new Map<string, OpAccum>();
  private readonly byRoute = new Map<string, OpAccum>();
  private readonly byUpstreamPath = new Map<string, OpAccum>();

  private readonly recent: SwapOpsEvent[] = [];
  private readonly recentUpstream: SwapOpsEvent[] = [];
  private readonly targetRps: number;

  constructor(opts: SwapOpsCollectorOptions = {}) {
    this.targetRps =
      typeof opts.uniswapApiRpsLimit === "number" && Number.isFinite(opts.uniswapApiRpsLimit)
        ? Math.max(0, opts.uniswapApiRpsLimit)
        : 6;
  }

  /** Ingest a batch of events. Never throws — bad fields are ignored. */
  public ingest(events: SwapOpsEventInput[]): number {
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

  private normalize(raw: SwapOpsEventInput): SwapOpsEvent | null {
    const kind = raw.kind;
    if (
      kind !== "attempt" &&
      kind !== "success" &&
      kind !== "failure" &&
      kind !== "rate_limited" &&
      kind !== "upstream_call"
    ) {
      return null;
    }
    const now = Date.now();
    const ts = typeof raw.ts === "number" && Number.isFinite(raw.ts) ? raw.ts : now;
    return {
      ts,
      kind,
      stage: clampLabel(raw.stage) || (kind === "upstream_call" ? "upstream" : "unknown"),
      route: raw.route ? clampLabel(raw.route) : undefined,
      code: raw.code ? clampLabel(raw.code) : undefined,
      httpStatus: numOrUndef(raw.httpStatus),
      upstreamStatus: numOrUndef(raw.upstreamStatus),
      limiter: raw.limiter === "nest-api" || raw.limiter === "uniswap" ? raw.limiter : undefined,
      provider: raw.provider ? clampLabel(raw.provider) : undefined,
      routeKind: raw.routeKind ? clampLabel(raw.routeKind) : undefined,
      correlationId: raw.correlationId ? String(raw.correlationId).slice(0, 64) : undefined,
      durationMs: numOrUndef(raw.durationMs),
      walletAddress: raw.walletAddress ? String(raw.walletAddress).slice(0, 24) : undefined,
      message: raw.message ? String(raw.message).slice(0, 240) : undefined,
      upstreamPath: raw.upstreamPath ? clampLabel(raw.upstreamPath) : undefined,
      upstreamMethod: raw.upstreamMethod
        ? String(raw.upstreamMethod).toUpperCase().slice(0, 8)
        : undefined,
    };
  }

  private record(evt: SwapOpsEvent): void {
    this.lastEventAt = Math.max(this.lastEventAt ?? 0, evt.ts);

    if (evt.kind === "upstream_call") {
      this.recordUpstream(evt);
      return;
    }

    const isError = evt.kind === "failure" || evt.kind === "rate_limited";

    switch (evt.kind) {
      case "attempt":
        this.attempts += 1;
        this.attemptRate.increment();
        break;
      case "success":
        this.successes += 1;
        this.successRate.increment();
        break;
      case "failure":
        this.failures += 1;
        this.failureRate.increment();
        break;
      case "rate_limited":
        this.rateLimited += 1;
        this.rateLimitedRate.increment();
        if (evt.limiter === "nest-api") this.rateLimitedNestApi += 1;
        else this.rateLimitedUniswap += 1;
        break;
    }

    if (isError && evt.code) this.bumpCode(evt.code);
    if (evt.kind !== "attempt") {
      this.bumpOp(this.byStage, evt.stage, isError, evt.durationMs);
      if (evt.route) this.bumpOp(this.byRoute, evt.route, isError, evt.durationMs);
    }

    this.recent.unshift(evt);
    if (this.recent.length > RECENT_CAPACITY) this.recent.length = RECENT_CAPACITY;
  }

  private recordUpstream(evt: SwapOpsEvent): void {
    this.upstreamTotal += 1;
    this.upstreamCallRate.increment();
    if (typeof evt.durationMs === "number" && Number.isFinite(evt.durationMs)) {
      this.upstreamLatencyTotalMs += evt.durationMs;
    }

    const status = evt.upstreamStatus;
    const rateLimited = status === 429 || status === 419;
    const ok = typeof status === "number" && status >= 200 && status < 300;
    if (rateLimited) this.upstreamRateLimited += 1;
    else if (ok) this.upstreamOk += 1;
    else this.upstreamError += 1;

    const path = evt.upstreamPath || "unknown";
    this.bumpOp(this.byUpstreamPath, path, !ok, evt.durationMs);

    this.recentUpstream.unshift(evt);
    if (this.recentUpstream.length > RECENT_UPSTREAM_CAPACITY) {
      this.recentUpstream.length = RECENT_UPSTREAM_CAPACITY;
    }
  }

  private bumpCode(code: string): void {
    if (!this.byCode.has(code) && this.byCode.size >= MAX_CODES) return;
    this.byCode.set(code, (this.byCode.get(code) ?? 0) + 1);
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

  public snapshot(): SwapOpsMetrics {
    const outcomes = this.successes + this.failures + this.rateLimited;
    const callsPerSec = this.upstreamCallRate.perSecond();
    const peakCallsPerSec = this.upstreamCallRate.peakPerSecond();
    const target = this.targetRps;
    return {
      connected: this.lastEventAt !== null,
      lastEventAt: this.lastEventAt,
      totals: {
        attempts: this.attempts,
        successes: this.successes,
        failures: this.failures,
        rateLimited: this.rateLimited,
        rateLimitedNestApi: this.rateLimitedNestApi,
        rateLimitedUniswap: this.rateLimitedUniswap,
      },
      rates: {
        attemptsPerMin: this.attemptRate.perMinute(),
        successPerMin: this.successRate.perMinute(),
        failuresPerMin: this.failureRate.perMinute(),
        rateLimitedPerMin: this.rateLimitedRate.perMinute(),
      },
      successRatePercent: outcomes > 0 ? (this.successes / outcomes) * 100 : null,
      byCode: this.rollupCodes(),
      byStage: rollupOps(this.byStage),
      byRoute: rollupOps(this.byRoute),
      recent: this.recent.slice(0, 100),
      upstream: {
        targetRps: target,
        callsTotal: this.upstreamTotal,
        callsOk: this.upstreamOk,
        callsRateLimited: this.upstreamRateLimited,
        callsError: this.upstreamError,
        callsPerSec,
        peakCallsPerSec,
        budgetUsedPercent: target > 0 ? (callsPerSec / target) * 100 : null,
        peakBudgetUsedPercent: target > 0 ? (peakCallsPerSec / target) * 100 : null,
        avgLatencyMs: this.upstreamTotal > 0 ? this.upstreamLatencyTotalMs / this.upstreamTotal : 0,
        byPath: rollupOps(this.byUpstreamPath),
        recent: this.recentUpstream.slice(0, 80),
      },
    };
  }

  private rollupCodes(): SwapCodeStat[] {
    return [...this.byCode.entries()]
      .map(([code, count]) => ({ code, count }))
      .sort((a, b) => b.count - a.count);
  }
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
  return String(v ?? "").slice(0, 80);
}

function numOrUndef(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}
