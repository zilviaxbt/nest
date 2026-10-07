import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { IChainClient } from "../interfaces";
import type { AppConfig } from "../types";
import { NoopLogger } from "../test/kit";
import {
  INGEST_STALL_MIN_GAP_BLOCKS,
  INGEST_STALL_MS,
  OutcomeStallTracker,
} from "./ingestOutcome";
import { FALLBACK_CRITICAL_AFTER_MS, MetricsService } from "./MetricsService";
import type {
  ApiMetrics,
  ChainCatchUpMetrics,
  ExplorerMetrics,
  HealthSummary,
  IndexerMetrics,
  IngestionMetrics,
  IngestionRateSnapshot,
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

/** Private seams: healthSummary is what the dashboard's hero banner renders. */
interface HealthSeam {
  refreshNodeProbe(): Promise<void>;
  buildChain(i: {
    nowMs: number;
    dexWatermark: number | null;
    explorer: ExplorerMetrics;
    ingestion: IngestionRateSnapshot;
    rpcFailover: RpcFailoverMetrics;
    dexGaps: null;
    explorerGaps: null;
  }): ChainCatchUpMetrics;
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
    chain?: ChainCatchUpMetrics | null,
  ): HealthSummary;
}

/** The node every fixture is measured against: following, head 100,000, fresh. */
const NODE_HEAD = 100_000;

function makeService(): HealthSeam {
  // The incident configuration: maxLag == backfill. (loadConfig now refuses it
  // at boot; built directly here so the health rule is proven against the exact
  // production shape.)
  const config = {
    explorer: { maxLagBlocks: 5000, backfillBlocks: 5000 },
    indexer: { confirmations: 40 },
  } as unknown as AppConfig;
  const nodeProbe = {
    getSyncStatus: () => Promise.resolve(false),
    getBlockNumber: () => Promise.resolve(NODE_HEAD),
    getBlockTimestamp: () => Promise.resolve(Math.floor(Date.now() / 1000) - 1),
  } as unknown as IChainClient;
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
    { nodeProbe },
  );
  return svc as unknown as HealthSeam;
}

/** Probe the node, derive the chain block, then the health summary — one snapshot's worth. */
async function evaluate(
  svc: HealthSeam,
  indexer: IndexerMetrics,
  ing: IngestionMetrics,
  explorer: ExplorerMetrics,
): Promise<HealthSummary> {
  await svc.refreshNodeProbe();
  const chain = svc.buildChain({
    nowMs: Date.now(),
    dexWatermark: indexer.lastProcessedBlock,
    explorer,
    ingestion: {
      swapsPerMin: ing.swapsPerMin,
      blocksPerMin: ing.blocksPerMin,
      liveBlocksPerMin: ing.liveBlocksPerMin ?? ing.blocksPerMin,
      replayBlocksPerMin: ing.replayBlocksPerMin ?? 0,
      historyBlocksPerMin: 0,
      lastLiveCommitAt: null,
    },
    rpcFailover: noFailover(),
    dexGaps: null,
    explorerGaps: null,
  });
  return svc.healthSummary(
    indexer,
    ing,
    quietRpc(),
    quietApi(),
    calmProcess(),
    quietSwapOps(),
    quietTraffic(),
    noFailover(),
    explorer,
    chain,
  );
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

  function callHealth(svc: HealthSeam, explorer: ExplorerMetrics): Promise<HealthSummary> {
    return evaluate(svc, healthyIndexer(), ingestion(), explorer);
  }

  it("goes CRITICAL when the outcome counter freezes while the watermark looks alive (the incident shape)", async () => {
    const svc = makeService();
    // The exact incident: lag riding maxLagBlocks (~5300 with confirmations),
    // watermark-derived rate healthy, counter frozen. Lag alerting alone reads
    // this as green — 5300 is comfortably inside the designed catch-up band.
    const frozen = () =>
      explorerFixture({ ingestBlocksFlushedTotal: 1_000, indexedBlock: NODE_HEAD - 5_300, blocksPerMin: 600 });

    const first = await callHealth(svc, frozen());
    expect(first.status).toBe("healthy"); // exactly how the incident looked
    expect(first.alerts.some((a) => a.level === "critical")).toBe(false);

    vi.setSystemTime(T0 + INGEST_STALL_MS + 60_000);
    const second = await callHealth(svc, frozen());
    const crit = second.alerts.find((a) => a.component === "explorer" && a.level === "critical");
    expect(crit).toBeDefined();
    expect(crit!.message).toContain("Explorer ingestion stopped");
    expect(crit!.message).toContain("watermark motion is not ingestion");
    expect(second.status).toBe("unhealthy");
  });

  it("stays quiet while committed blocks keep flowing, even with the same lag", async () => {
    const svc = makeService();
    await callHealth(svc, explorerFixture({ ingestBlocksFlushedTotal: 1_000 }));
    vi.setSystemTime(T0 + INGEST_STALL_MS + 60_000);
    const result = await callHealth(svc, explorerFixture({ ingestBlocksFlushedTotal: 3_400 }));
    expect(result.alerts.some((a) => a.component === "explorer" && a.level === "critical")).toBe(
      false,
    );
  });

  it("requires real work to do: a frozen counter with a small head-gap is not an incident", async () => {
    const svc = makeService();
    const caughtUp = () =>
      explorerFixture({
        ingestBlocksFlushedTotal: 1_000,
        indexedBlock: NODE_HEAD - (INGEST_STALL_MIN_GAP_BLOCKS - 100),
      });
    await callHealth(svc, caughtUp());
    vi.setSystemTime(T0 + INGEST_STALL_MS + 60_000);
    const result = await callHealth(svc, caughtUp());
    expect(result.alerts.some((a) => a.component === "explorer" && a.level === "critical")).toBe(
      false,
    );
  });

  it("never fires without an outcome counter (older explorer build / meta blip)", async () => {
    const svc = makeService();
    const noCounter = () => explorerFixture({ ingestBlocksFlushedTotal: null });
    await callHealth(svc, noCounter());
    vi.setSystemTime(T0 + INGEST_STALL_MS + 60_000);
    const result = await callHealth(svc, noCounter());
    expect(result.alerts.some((a) => a.component === "explorer" && a.level === "critical")).toBe(
      false,
    );
  });

  // The symmetric DEX-side rule reads the LIVE meter: gap replay shares the
  // total meter and used to keep this rule structurally unfireable.
  function callDexHealth(
    svc: HealthSeam,
    indexer: IndexerMetrics,
    ing: IngestionMetrics,
  ): Promise<HealthSummary> {
    // Explorer engine off: its rules stay out of the DEX assertions.
    return evaluate(
      svc,
      indexer,
      ing,
      explorerFixture({ coreIndexerEnabled: false, ingestBlocksFlushedTotal: null }),
    );
  }

  it("goes CRITICAL when DEX blocks/min flatlines while the indexer is behind head", async () => {
    const svc = makeService();
    // 2000 behind: inside the skip-ahead valve's warn band (no lag alert), so
    // only the outcome rule can catch the stall — same lesson as the explorer.
    const behind = () => healthyIndexer({ lastProcessedBlock: NODE_HEAD - 2_000 });

    const first = await callDexHealth(svc, behind(), ingestion({ blocksPerMin: 0 }));
    expect(first.alerts.some((a) => a.level === "critical")).toBe(false);

    vi.setSystemTime(T0 + INGEST_STALL_MS + 60_000);
    const second = await callDexHealth(svc, behind(), ingestion({ blocksPerMin: 0 }));
    const crit = second.alerts.find((a) => a.component === "indexer" && a.level === "critical");
    expect(crit).toBeDefined();
    expect(crit!.message).toContain("DEX ingestion stopped");
    expect(second.status).toBe("unhealthy");
  });

  it("stays quiet while the DEX live tail lands blocks, even when behind", async () => {
    const svc = makeService();
    const behind = () => healthyIndexer({ lastProcessedBlock: NODE_HEAD - 2_000 });
    await callDexHealth(svc, behind(), ingestion({ blocksPerMin: 500 }));
    vi.setSystemTime(T0 + INGEST_STALL_MS + 60_000);
    const result = await callDexHealth(svc, behind(), ingestion({ blocksPerMin: 500 }));
    expect(result.alerts.some((a) => a.component === "indexer" && a.level === "critical")).toBe(
      false,
    );
  });

  it("fires while REPLAY keeps the total meter moving and the live tail is frozen", async () => {
    const svc = makeService();
    const behind = () => healthyIndexer({ lastProcessedBlock: NODE_HEAD - 2_000 });
    const replayOnly = () => ingestion({ blocksPerMin: 250, liveBlocksPerMin: 0, replayBlocksPerMin: 250 });
    await callDexHealth(svc, behind(), replayOnly());
    vi.setSystemTime(T0 + INGEST_STALL_MS + 60_000);
    const result = await callDexHealth(svc, behind(), replayOnly());
    expect(result.alerts.some((a) => a.message.startsWith("DEX ingestion stopped"))).toBe(true);
  });

  it("does not fire for a tail parked ABOVE the node (nothing to ingest is not a stall)", async () => {
    const svc = makeService();
    const parked = () => healthyIndexer({ lastProcessedBlock: NODE_HEAD + 4_000_000 });
    await callDexHealth(svc, parked(), ingestion({ blocksPerMin: 0 }));
    vi.setSystemTime(T0 + INGEST_STALL_MS + 60_000);
    const result = await callDexHealth(svc, parked(), ingestion({ blocksPerMin: 0 }));
    expect(result.alerts.some((a) => a.level === "critical")).toBe(false);
    expect(result.alerts.find((a) => a.message.startsWith("DEX tail parked"))?.level).toBe("warn");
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
      lastLagProbeAt: null,
      primaryHead: null,
      fallbackHead: null,
      lagTripsTotal: 0,
      fallbackChainCheck: "verified",
      fallbackChainId: 4663,
      expectedChainId: 4663,
      refusedFailovers: 0,
      lastRefusedAt: null,
      lastRefusedReason: null,
      beyondHeadRefusals: 0,
      ...overrides,
    };
  }

  function callHealth(svc: HealthSeam, role: RpcFailoverRoleStat, rpc: RpcMetrics = quietRpc()): HealthSummary {
    return svc.healthSummary(
      healthyIndexer(),
      ingestion(),
      rpc,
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

    // "Longer than 15 minutes": at the boundary itself the trip is still the warn.
    vi.setSystemTime(T0 + FALLBACK_CRITICAL_AFTER_MS);
    const boundary = callHealth(svc, foRole({ updatedAt: T0 + FALLBACK_CRITICAL_AFTER_MS - 5_000 }));
    expect(boundary.alerts.filter((a) => a.component === "rpc").map((a) => a.level)).toEqual(["warn"]);
    expect(boundary.status).toBe("degraded");

    vi.setSystemTime(T0 + FALLBACK_CRITICAL_AFTER_MS + 1_000);
    const persisting = callHealth(svc, foRole({ updatedAt: T0 + FALLBACK_CRITICAL_AFTER_MS - 4_000 }));
    const rpc = persisting.alerts.filter((a) => a.component === "rpc");
    expect(rpc.map((a) => a.level)).toEqual(["critical"]);
    expect(rpc[0].message).toMatch(/^RPC FALLBACK MODE — indexer serving from the secondary endpoint for /);
    expect(rpc[0].message).toContain("the hosted provider is now the only data path");
    expect(persisting.status).toBe("unhealthy");
  });

  it("the fallback provider failing its own calls is critical and unhealthy, whichever endpoint is serving", () => {
    // ≥ 5 failures/min that are ≥ 50% of this process's fallback calls (the `fallback:` meter).
    const failing = quietRpc({ fallbackCallsPerMin: 6, fallbackErrorsPerMin: 6 });

    const armed = callHealth(makeService(), foRole({ mode: "primary" }), failing);
    const crit = armed.alerts.find((a) => a.component === "rpc" && a.level === "critical");
    expect(crit?.message).toMatch(/^FALLBACK RPC FAILING — /);
    expect(crit?.message).toContain("a primary outage now would have no fallback");
    expect(armed.status).toBe("unhealthy");

    const stranded = callHealth(makeService(), foRole({}), failing);
    const rpc = stranded.alerts.filter((a) => a.component === "rpc");
    expect(rpc.map((a) => `${a.level}:${a.message.split(" — ")[0]}`)).toEqual([
      "warn:RPC FALLBACK MODE",
      "critical:FALLBACK RPC FAILING",
    ]);
    expect(rpc[1].message).toContain("roles in fallback mode are losing data");
    expect(stranded.status).toBe("unhealthy");
  });
});
