import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AppConfig } from "../types";
import { NoopLogger } from "../test/kit";
import {
  INGEST_STALL_MIN_GAP_BLOCKS,
  INGEST_STALL_MS,
  OutcomeStallTracker,
} from "./ingestOutcome";
import { MetricsService, RPC_FALLBACK_PERSIST_MS } from "./MetricsService";
import type {
  ApiMetrics,
  ExplorerMetrics,
  HealthSummary,
  IndexerMetrics,
  IngestionMetrics,
  ProcessMetrics,
  RpcFailoverMetrics,
  RpcFailoverRoleStat,
  RpcMetrics,
  SwapOpsMetrics,
  TrafficOpsMetrics,
} from "./types";

describe("OutcomeStallTracker", () => {
  it("counter: movement, first observation and resets all read as 0; frozen accumulates", () => {
    const t = new OutcomeStallTracker();
    expect(t.observeCounter(100, 1_000)).toBe(0); // first observation seeds
    expect(t.observeCounter(150, 2_000)).toBe(0); // growth
    expect(t.observeCounter(150, 62_000)).toBe(60_000); // frozen for a minute
    expect(t.observeCounter(150, 122_000)).toBe(120_000); // still frozen
    expect(t.observeCounter(10, 123_000)).toBe(0); // reset (wiped meta) = movement
  });

  it("counter: unknown returns null and does not reset the stall clock", () => {
    const t = new OutcomeStallTracker();
    expect(t.observeCounter(null, 500)).toBeNull(); // absent counter never alerts
    expect(t.observeCounter(100, 1_000)).toBe(0);
    expect(t.observeCounter(null, 50_000)).toBeNull(); // read blip
    // The blip did NOT restart the clock: still measured from the last movement.
    expect(t.observeCounter(100, 61_000)).toBe(60_000);
  });

  it("movement: first observation seeds the clock; continuous stillness accumulates", () => {
    const t = new OutcomeStallTracker();
    expect(t.observeMovement(false, 1_000)).toBe(0); // fresh start can't alert
    expect(t.observeMovement(false, 31_000)).toBe(30_000);
    expect(t.observeMovement(true, 32_000)).toBe(0);
    expect(t.observeMovement(false, 92_000)).toBe(60_000);
  });
});

/** Private seam: healthSummary is what the dashboard's hero banner renders. */
interface HealthSeam {
  healthSummary(
    indexer: IndexerMetrics,
    ingestion: IngestionMetrics,
    rpc: RpcMetrics,
    api: ApiMetrics,
    process: ProcessMetrics,
    swapOps: SwapOpsMetrics,
    trafficOps: TrafficOpsMetrics,
    rpcFailover: RpcFailoverMetrics,
    explorer: ExplorerMetrics,
  ): HealthSummary;
}

function makeService(): HealthSeam {
  // The incident configuration: maxLag == backfill. (loadConfig now refuses it
  // at boot; built directly here so the health rule is proven against the exact
  // production shape.)
  const config = {
    explorer: { maxLagBlocks: 5000, backfillBlocks: 5000 },
  } as unknown as AppConfig;
  const svc = new MetricsService(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    config,
    new NoopLogger(),
    null,
  );
  return svc as unknown as HealthSeam;
}

function healthyIndexer(overrides: Partial<IndexerMetrics> = {}): IndexerMetrics {
  return {
    chainId: 4663,
    chainHead: 100_000,
    lastProcessedBlock: 99_990,
    blocksBehind: 10,
    syncEtaSec: null,
    backfillEtaSec: null,
    synced: true,
    backfillTargetFloor: 50_000,
    backfillFloorReached: 50_000,
    backfillComplete: true,
    backfillProgressPercent: 100,
    backfillBlocksRemaining: 0,
    ...overrides,
  };
}

function ingestion(overrides: Partial<IngestionMetrics> = {}): IngestionMetrics {
  return { swapsPerMin: 10, blocksPerMin: 600, swapCoverage24hPercent: 100, ...overrides };
}

function quietRpc(overrides: Partial<RpcMetrics> = {}): RpcMetrics {
  return {
    totalCalls: 0,
    totalErrors: 0,
    errorsPerMin: 0,
    rateLimitHits: 0,
    rateLimitHitsPerMin: 0,
    totalReverts: 0,
    revertsPerMin: 0,
    callsPerMin: 0,
    avgMs: 0,
    byOp: [],
    ...overrides,
  };
}

function quietApi(): ApiMetrics {
  return {
    totalRequests: 0,
    totalErrors: 0,
    errorsPerMin: 0,
    requestsPerMin: 0,
    avgLatencyMs: 0,
    byRoute: [],
  };
}

function calmProcess(): ProcessMetrics {
  return {
    pid: 1,
    nodeVersion: "v22.0.0",
    uptimeSec: 3600,
    cpuPercent: 10,
    memory: { rssBytes: 0, heapUsedBytes: 0, heapTotalBytes: 0, externalBytes: 0 },
    eventLoopDelayMs: { mean: 1, max: 5, p99: 10 },
  };
}

function quietSwapOps(): SwapOpsMetrics {
  return {
    connected: false,
    lastEventAt: null,
    totals: {
      attempts: 0,
      successes: 0,
      failures: 0,
      rateLimited: 0,
      rateLimitedNestApi: 0,
      rateLimitedUniswap: 0,
    },
    rates: { attemptsPerMin: 0, successPerMin: 0, failuresPerMin: 0, rateLimitedPerMin: 0 },
    successRatePercent: null,
    byCode: [],
    byStage: [],
    byRoute: [],
    recent: [],
    upstream: {
      targetRps: 0,
      callsTotal: 0,
      callsOk: 0,
      callsRateLimited: 0,
      callsError: 0,
      callsPerSec: 0,
      peakCallsPerSec: 0,
      budgetUsedPercent: null,
      peakBudgetUsedPercent: null,
      avgLatencyMs: 0,
      byPath: [],
      recent: [],
    },
  };
}

function quietTraffic(): TrafficOpsMetrics {
  return {
    connected: false,
    lastEventAt: null,
    totals: {
      requests: 0,
      errors4xx: 0,
      errors5xx: 0,
      rateLimited: 0,
      blocked: 0,
      fromWeb: 0,
      fromNestApi: 0,
    },
    rates: {
      requestsPerMin: 0,
      errorsPerMin: 0,
      errors4xxPerMin: 0,
      errors5xxPerMin: 0,
      rateLimitedPerMin: 0,
      blockedPerMin: 0,
      uniqueIpsPerMin: 0,
    },
    topIpSharePercent: 0,
    errorRatePercent: null,
    pressure: "normal",
    byPath: [],
    bySource: [],
    byUaClass: [],
    topIps: [],
    recent: [],
  };
}

function noFailover(): RpcFailoverMetrics {
  return { configured: false, fallbackActive: false, roles: [] };
}

function explorerFixture(overrides: Partial<ExplorerMetrics> = {}): ExplorerMetrics {
  return {
    enabled: true,
    coreIndexerEnabled: true,
    chainId: 4663,
    chainHead: 100_000,
    indexedBlock: 94_700,
    blocksBehind: 5_300,
    synced: false,
    lastIndexedTs: null,
    decoderVersion: 1,
    blocksPerMin: 600, // the watermark-derived rate the incident faked all day
    ingestBlocksFlushedTotal: 1_000,
    ingestBlocksFlushedAt: 0,
    ingestBlocksPerMin: null,
    backfillProgressPercent: null,
    backfillBlocksRemaining: null,
    backfillComplete: null,
    backfillEtaSec: null,
    receiptBackfillEnabled: false,
    receiptsMissing: 0,
    receiptsEnrichedPercent: null,
    dbBackend: "postgres",
    history: {
      windowBlocks: 0,
      floor: null,
      targetFloor: null,
      complete: null,
      remaining: null,
      progressPercent: null,
    },
    relationships: { block: null, blocksBehind: null },
    addressBackfill: { enabled: false, queueLength: 0, recent: [] },
    counts: {
      blocks: 0,
      transactions: 0,
      tokenTransfers: 0,
      nativeTransfers: 0,
      contractCreations: 0,
      relationships: 0,
    },
    ...overrides,
  };
}

describe("healthSummary ingestion-outcome rules (2026-08-12 incident)", () => {
  const T0 = 1_754_000_000_000;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function callHealth(svc: HealthSeam, explorer: ExplorerMetrics): HealthSummary {
    return svc.healthSummary(
      healthyIndexer(),
      ingestion(),
      quietRpc(),
      quietApi(),
      calmProcess(),
      quietSwapOps(),
      quietTraffic(),
      noFailover(),
      explorer,
    );
  }

  it("goes CRITICAL when the outcome counter freezes while the watermark looks alive (the incident shape)", () => {
    const svc = makeService();
    // The exact incident: lag riding maxLagBlocks (~5300 with confirmations),
    // watermark-derived rate healthy, counter frozen. Lag alerting alone reads
    // this as green — 5300 is comfortably inside the designed catch-up band.
    const frozen = () =>
      explorerFixture({ ingestBlocksFlushedTotal: 1_000, blocksBehind: 5_300, blocksPerMin: 600 });

    const first = callHealth(svc, frozen());
    expect(first.status).toBe("healthy"); // exactly how the incident looked
    expect(first.alerts.some((a) => a.level === "critical")).toBe(false);

    vi.setSystemTime(T0 + INGEST_STALL_MS + 60_000);
    const second = callHealth(svc, frozen());
    const crit = second.alerts.find((a) => a.component === "explorer" && a.level === "critical");
    expect(crit).toBeDefined();
    expect(crit!.message).toContain("Explorer ingestion stopped");
    expect(crit!.message).toContain("watermark motion is not ingestion");
    expect(second.status).toBe("unhealthy");
  });

  it("stays quiet while committed blocks keep flowing, even with the same lag", () => {
    const svc = makeService();
    callHealth(svc, explorerFixture({ ingestBlocksFlushedTotal: 1_000 }));
    vi.setSystemTime(T0 + INGEST_STALL_MS + 60_000);
    const result = callHealth(svc, explorerFixture({ ingestBlocksFlushedTotal: 3_400 }));
    expect(result.alerts.some((a) => a.component === "explorer" && a.level === "critical")).toBe(
      false,
    );
  });

  it("requires real work to do: a frozen counter with a small head-gap is not an incident", () => {
    const svc = makeService();
    const caughtUp = () =>
      explorerFixture({
        ingestBlocksFlushedTotal: 1_000,
        blocksBehind: INGEST_STALL_MIN_GAP_BLOCKS - 100,
        synced: true,
      });
    callHealth(svc, caughtUp());
    vi.setSystemTime(T0 + INGEST_STALL_MS + 60_000);
    const result = callHealth(svc, caughtUp());
    expect(result.alerts.some((a) => a.component === "explorer" && a.level === "critical")).toBe(
      false,
    );
  });

  it("never fires without an outcome counter (older explorer build / meta blip)", () => {
    const svc = makeService();
    const noCounter = () => explorerFixture({ ingestBlocksFlushedTotal: null });
    callHealth(svc, noCounter());
    vi.setSystemTime(T0 + INGEST_STALL_MS + 60_000);
    const result = callHealth(svc, noCounter());
    expect(result.alerts.some((a) => a.component === "explorer" && a.level === "critical")).toBe(
      false,
    );
  });

  // The symmetric DEX-side rule: ingestion.blocksPerMin is outcome-based
  // already (LogPoller counts blocks it actually processed), but nothing
  // alerted when it flatlined while the indexer sat behind head.
  function callDexHealth(
    svc: HealthSeam,
    indexer: IndexerMetrics,
    ing: IngestionMetrics,
  ): HealthSummary {
    return svc.healthSummary(
      indexer,
      ing,
      quietRpc(),
      quietApi(),
      calmProcess(),
      quietSwapOps(),
      quietTraffic(),
      noFailover(),
      // Explorer engine off: its rules stay out of the DEX assertions.
      explorerFixture({
        coreIndexerEnabled: false,
        ingestBlocksFlushedTotal: null,
        blocksBehind: null,
        synced: null,
      }),
    );
  }

  it("goes CRITICAL when DEX blocks/min flatlines while the indexer is behind head", () => {
    const svc = makeService();
    // 2000 behind: inside the skip-ahead valve's warn band (no lag alert), so
    // only the outcome rule can catch the stall — same lesson as the explorer.
    const behind = () =>
      healthyIndexer({ synced: false, blocksBehind: 2_000, lastProcessedBlock: 98_000 });

    const first = callDexHealth(svc, behind(), ingestion({ blocksPerMin: 0 }));
    expect(first.alerts.some((a) => a.level === "critical")).toBe(false);

    vi.setSystemTime(T0 + INGEST_STALL_MS + 60_000);
    const second = callDexHealth(svc, behind(), ingestion({ blocksPerMin: 0 }));
    const crit = second.alerts.find((a) => a.component === "indexer" && a.level === "critical");
    expect(crit).toBeDefined();
    expect(crit!.message).toContain("DEX ingestion stopped");
    expect(second.status).toBe("unhealthy");
  });

  it("stays quiet while the DEX poller lands blocks, even when behind", () => {
    const svc = makeService();
    const behind = () =>
      healthyIndexer({ synced: false, blocksBehind: 2_000, lastProcessedBlock: 98_000 });
    callDexHealth(svc, behind(), ingestion({ blocksPerMin: 500 }));
    vi.setSystemTime(T0 + INGEST_STALL_MS + 60_000);
    const result = callDexHealth(svc, behind(), ingestion({ blocksPerMin: 500 }));
    expect(result.alerts.some((a) => a.component === "indexer" && a.level === "critical")).toBe(
      false,
    );
  });
});

describe("healthSummary RPC error-rate calibration (reverts are not failures)", () => {
  const T0 = 1_754_000_000_000;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function callHealth(svc: HealthSeam, rpc: RpcMetrics): HealthSummary {
    return svc.healthSummary(
      healthyIndexer(),
      ingestion(),
      rpc,
      quietApi(),
      calmProcess(),
      quietSwapOps(),
      quietTraffic(),
      noFailover(),
      explorerFixture({ synced: true, blocksBehind: 0, ingestBlocksFlushedTotal: null }),
    );
  }

  it("stays green on a stream of benign deterministic reverts (pair-discovery probes)", () => {
    // The miscalibration this pins: discovery probes slot0/getReserves on
    // non-pairs all day; those reverts used to feed errorsPerMin and held the
    // "RPC calls failing" warn amber on a perfectly healthy transport.
    const result = callHealth(
      makeService(),
      quietRpc({ totalCalls: 5_000, totalReverts: 900, revertsPerMin: 40 }),
    );
    expect(result.alerts.some((a) => a.component === "rpc")).toBe(false);
    expect(result.status).toBe("healthy");
  });

  it("warns on transport failures, with copy that names transport and excludes reverts", () => {
    const result = callHealth(
      makeService(),
      quietRpc({ totalCalls: 5_000, totalErrors: 12, errorsPerMin: 3 }),
    );
    const warn = result.alerts.find((a) => a.component === "rpc" && a.level === "warn");
    expect(warn).toBeDefined();
    expect(warn!.message).toContain("RPC transport failing");
    expect(warn!.message).toContain("3/min");
    expect(warn!.message).toContain("reverts excluded");
  });

  it("keeps the recovered-system info line when errors stop flowing", () => {
    const result = callHealth(
      makeService(),
      quietRpc({ totalCalls: 5_000, totalErrors: 12, errorsPerMin: 0 }),
    );
    const info = result.alerts.find((a) => a.component === "rpc");
    expect(info).toBeDefined();
    expect(info!.level).toBe("info");
    expect(info!.message).toContain("none in the last minute");
  });
});

describe("healthSummary RPC failover tiers (owner ruling O6)", () => {
  const T0 = 1_754_000_000_000;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function foRole(overrides: Partial<RpcFailoverRoleStat>): RpcFailoverRoleStat {
    return {
      role: "indexer",
      mode: "fallback",
      since: T0,
      failoverCount: 1,
      lastFailoverAt: T0,
      lastFailoverReason: "getLogs: connect ETIMEDOUT",
      lastRecoveryAt: null,
      updatedAt: T0,
      stale: false,
      fallbackErroring: false,
      consecutiveFallbackFailures: 0,
      lastFallbackFailureAt: null,
      ...overrides,
    };
  }

  function callHealth(svc: HealthSeam, role: RpcFailoverRoleStat): HealthSummary {
    return svc.healthSummary(
      healthyIndexer(),
      ingestion(),
      quietRpc(),
      quietApi(),
      calmProcess(),
      quietSwapOps(),
      quietTraffic(),
      { configured: true, fallbackActive: role.mode === "fallback" && !role.stale, roles: [role] },
      explorerFixture({ synced: true, blocksBehind: 0, ingestBlocksFlushedTotal: null }),
    );
  }

  it("a fresh failover degrades; the same failover past 15 minutes is critical and unhealthy", () => {
    const svc = makeService();
    const fresh = callHealth(svc, foRole({}));
    expect(fresh.status).toBe("degraded");
    expect(fresh.alerts.filter((a) => a.component === "rpc").map((a) => a.level)).toEqual(["warn"]);

    vi.setSystemTime(T0 + RPC_FALLBACK_PERSIST_MS);
    const persisting = callHealth(svc, foRole({ updatedAt: T0 + RPC_FALLBACK_PERSIST_MS - 5_000 }));
    const rpc = persisting.alerts.filter((a) => a.component === "rpc");
    expect(rpc.map((a) => a.level)).toEqual(["critical"]);
    expect(rpc[0].message).toContain("RPC FALLBACK MODE PERSISTING");
    expect(persisting.status).toBe("unhealthy");
  });

  it("an erroring fallback behind a healthy primary is critical", () => {
    const result = callHealth(
      makeService(),
      foRole({ mode: "primary", fallbackErroring: true, consecutiveFallbackFailures: 5, lastFallbackFailureAt: T0 }),
    );
    const crit = result.alerts.find((a) => a.component === "rpc" && a.level === "critical");
    expect(crit?.message).toContain("RPC FALLBACK PROVIDER ERRORING");
    expect(result.status).toBe("unhealthy");
  });
});
