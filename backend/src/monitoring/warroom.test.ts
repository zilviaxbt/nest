import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SyncStatus } from "../interfaces";
import {
  DEX_WATERMARK,
  EXPLORER_WATERMARK,
  makeHarness,
  NODE_HEAD,
  T0 as HARNESS_T0,
} from "../test/metricsHarness";
import { escHtml, renderWarroom } from "../test/warroomPageHarness";
import type {
  ChainCatchUpMetrics,
  MetricsSnapshot,
  PipelineState,
  PipelineSyncMetrics,
  RpcFailoverRoleStat,
} from "./types";
import {
  deriveGapLedgerState,
  deriveNodeState,
  derivePipelineState,
  deriveSourceState,
  summarizeChain,
} from "./chainState";
import { knownWindowsAt } from "./knownWindows";
import { explorerLagThresholds, indexerLagThresholds } from "./lagPolicy";
import {
  activeSourceNode,
  alertsForNode,
  buildWarRoomData,
  buildWarRoomPayload,
  deriveRpcProvider,
  edgeActivity,
  ingestStatusText,
  nodeStatus,
  redactTermsFor,
  scrubText,
  statusLabel,
  WARROOM_EDGES,
  WARROOM_NODE_IDS,
  WARROOM_NODES,
  type WarRoomData,
} from "./warroom";
import { WARROOM_HTML } from "./warroomPage";

/* --------------------------------- fixture ---------------------------------- */

const T0 = 1_700_000_000_000;

/** The archive node's WireGuard tunnel address (never rendered — label only). */
const WG_HOST = "10.203.77.1:8547";

/** A complete, quiet snapshot (no flow, no alerts); override per test. */
function makeSnapshot(mutate?: (s: MetricsSnapshot) => void): MetricsSnapshot {
  const s: MetricsSnapshot = {
    timestamp: T0,
    health: { status: "healthy", score: 100, alerts: [] },
    config: {
      chainId: 4663,
      rpcHost: "rpc.example-provider.com",
      apiPort: 4000,
      monitorPort: 9090,
      pollIntervalMs: 1000,
      logChunkSize: 500,
      backfillBlocks: 100_000,
      confirmations: 1,
      rpcMaxConcurrency: 4,
      rpcMaxRps: 10,
      swapRetentionHours: 72,
      candleRetentionDays: 30,
      candleFineRetentionDays: 7,
      dexDbBackend: "postgres",
      launchIndexing: true,
      dexFactories: 2,
      // Self-healing valves the lag policy derives thresholds from.
      indexerSkipAheadBlocks: 1_500,
      explorerMaxLagBlocks: 5_000,
      explorerBackfillBlocks: 2_000,
    },
    market: { nativeUsd: 3111.5 },
    capacity: {
      suggestedVcpu: 1,
      suggestedRamGb: 2,
      suggestedDiskGb: 20,
      bytesPerSwap: null,
      notes: [],
    },
    peaks: {
      since: 1,
      cpuPercent: { value: 0, at: 0 },
      rssBytes: { value: 0, at: 0 },
      hostRamPercent: { value: 0, at: 0 },
      loopP99Ms: { value: 0, at: 0 },
      suggestedVcpu: { value: 0, at: 0 },
      recentSpikes: [],
    },
    process: {
      pid: 1234,
      nodeVersion: "v22.0.0",
      uptimeSec: 3600,
      cpuPercent: 12,
      memory: {
        rssBytes: 256 * 1024 * 1024,
        heapUsedBytes: 1,
        heapTotalBytes: 1,
        externalBytes: 1,
      },
      eventLoopDelayMs: { mean: 1, max: 2, p99: 2 },
    },
    system: {
      platform: "linux",
      arch: "x64",
      cpuCount: 2,
      cpuModel: "cpu",
      loadAvg1: null,
      totalMemBytes: 1,
      freeMemBytes: 1,
      usedMemPercent: 50,
    },
    storage: {
      databasePath: "/srv/nest/data/nest.db",
      databaseBytes: 42_000_000,
      components: { mainBytes: 1, walBytes: 1, shmBytes: 1 },
    },
    database: {
      tokens: 100,
      pairs: 50,
      swaps: 12_345,
      launches: 7,
      candles: 999,
      pairHourly: 88,
      tokenListings: 3,
      traderStats: 40,
      swapArchive: 20_000,
    },
    indexer: {
      chainId: 4663,
      chainHead: 500_000,
      lastProcessedBlock: 500_000,
      blocksBehind: 0,
      syncEtaSec: null,
      backfillEtaSec: null,
      synced: true,
      backfillTargetFloor: null,
      backfillFloorReached: null,
      backfillComplete: true,
      backfillProgressPercent: 100,
      backfillBlocksRemaining: 0,
    },
    ingestion: { swapsPerMin: 0, blocksPerMin: 0, swapCoverage24hPercent: 100 },
    backfill: { tasks: [], allComplete: true, activeCount: 0 },
    explorer: {
      enabled: true,
      coreIndexerEnabled: true,
      chainId: 4663,
      chainHead: 500_000,
      indexedBlock: 500_000,
      blocksBehind: 0,
      synced: true,
      lastIndexedTs: 1_700_000_000,
      decoderVersion: 3,
      blocksPerMin: 0,
      ingestBlocksFlushedTotal: null,
      ingestBlocksFlushedAt: null,
      ingestBlocksPerMin: null,
      backfillProgressPercent: 100,
      backfillBlocksRemaining: 0,
      backfillComplete: true,
      backfillEtaSec: null,
      receiptBackfillEnabled: true,
      receiptsMissing: 0,
      receiptsEnrichedPercent: 100,
      dbBackend: "postgres",
      history: {
        windowBlocks: 0,
        floor: null,
        targetFloor: null,
        complete: null,
        remaining: null,
        progressPercent: null,
      },
      relationships: { block: 500_000, blocksBehind: 0 },
      addressBackfill: { enabled: true, queueLength: 0, recent: [] },
      counts: {
        blocks: 400_000,
        transactions: 900_000,
        tokenTransfers: 100,
        nativeTransfers: 200,
        contractCreations: 30,
        relationships: 5000,
      },
    },
    rpc: {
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
    },
    rpcUsage: {
      trackingSince: 1,
      totalCalls: 0,
      callsPerMin: 0,
      callsPerDayProjected: 0,
      projected30dCalls: 0,
      monthlyCap: 25_000_000,
      budgetUsedPercent: null,
      budgetUsedActualPercent: null,
      aligned: false,
      roles: [],
    },
    rpcFailover: { configured: false, fallbackActive: false, roles: [] },
    roster: {
      roles: [
        {
          role: "indexer",
          host: "nitro-node-vm",
          box: "node VM",
          pid: 4321,
          nodeVersion: "v22.23.2",
          startedAt: T0 - 3_600_000,
          jobs: ["LivePoller", "GapReplayer", "LaunchLogoJob"],
          updatedAt: T0,
          stale: false,
        },
        {
          role: "explorer",
          host: "nest-box-b",
          box: "box B",
          pid: 987,
          nodeVersion: "v22.23.2",
          startedAt: T0 - 7_200_000,
          jobs: ["CoreIndexer", "NftStatsJob"],
          updatedAt: T0,
          stale: false,
        },
      ],
    },
    api: {
      totalRequests: 0,
      totalErrors: 0,
      errorsPerMin: 0,
      requestsPerMin: 0,
      avgLatencyMs: 0,
      byRoute: [],
    },
    swapOps: {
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
    },
    trafficOps: {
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
    },
    treasury: {
      enabled: false,
      address: null,
      lastRefreshAt: null,
      lastError: null,
      native: { symbol: "ETH", balance: 0, balanceRaw: "0", priceUsd: null, valueUsd: null },
      nest: { symbol: "NEST", balance: 0, balanceRaw: "0", priceUsd: null, valueUsd: null },
      totalUsd: null,
    },
  };
  mutate?.(s);
  return s;
}

/** Quiet base data, then override per test. */
function data(mutate?: (d: WarRoomData) => void): WarRoomData {
  const d = buildWarRoomData(makeSnapshot());
  mutate?.(d);
  return d;
}

/** One role's failover-breaker report. */
function foRole(
  role: string,
  mode: "primary" | "fallback",
  extra: Partial<RpcFailoverRoleStat> = {},
): RpcFailoverRoleStat {
  return {
    role,
    mode,
    since: T0,
    failoverCount: mode === "fallback" ? 1 : 0,
    lastFailoverAt: mode === "fallback" ? T0 - 60_000 : null,
    lastFailoverReason: mode === "fallback" ? "getLogs: connect ETIMEDOUT" : null,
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
    ...extra,
  };
}

/** Today's production shape: self-hosted primary over the tunnel, breaker armed. */
function primaryPayload(mutate?: (s: MetricsSnapshot) => void) {
  return buildWarRoomPayload(
    makeSnapshot((s) => {
      s.config.rpcHost = WG_HOST;
      s.rpcFailover = {
        configured: true,
        fallbackActive: false,
        roles: [foRole("indexer", "primary"), foRole("explorer", "primary"), foRole("api", "primary")],
      };
      mutate?.(s);
    }),
  );
}

function activeEdges(p: { edges: Array<{ id: string; active: boolean }> }): Record<string, boolean> {
  return Object.fromEntries(p.edges.map((e) => [e.id, e.active]));
}

/* ---------------------------------- tests ----------------------------------- */

describe("deriveRpcProvider", () => {
  it("labels loopback and tunnel Nitro endpoints as self-hosted, everything else as hosted", () => {
    expect(deriveRpcProvider("rpc.example-provider.com")).toBe("hosted");
    expect(deriveRpcProvider("https://rpc.example.com/sk-live-key")).toBe("hosted");
    expect(deriveRpcProvider("127.0.0.1:8547")).toBe("self-hosted-node");
    expect(deriveRpcProvider("http://localhost:8547")).toBe("self-hosted-node");
    expect(deriveRpcProvider("LOCALHOST:8547")).toBe("self-hosted-node");
    expect(deriveRpcProvider("[::1]:8547")).toBe("self-hosted-node");
    // The node moved off-box: WireGuard tunnel / LAN addresses on the Nitro port.
    expect(deriveRpcProvider(WG_HOST)).toBe("self-hosted-node");
    expect(deriveRpcProvider(`http://${WG_HOST}`)).toBe("self-hosted-node");
    expect(deriveRpcProvider("192.168.1.20:8547")).toBe("self-hosted-node");
    expect(deriveRpcProvider("172.16.0.9:8547")).toBe("self-hosted-node");
    // A PUBLIC address on 8547 is not ours; a private one off the Nitro port isn't the node.
    expect(deriveRpcProvider("34.1.2.3:8547")).toBe("hosted");
    expect(deriveRpcProvider("10.203.77.1:8545")).toBe("hosted");
    // A different local port is NOT the archive slot.
    expect(deriveRpcProvider("127.0.0.1:8545")).toBe("hosted");
    expect(deriveRpcProvider("")).toBe("hosted");
  });
});

describe("scrubText / redactTermsFor", () => {
  const keyedUrl = "https://rpc.dwellir-example.com/sk-live-abc123def456xyz";
  const terms = redactTermsFor(keyedUrl);

  it("derives the raw string, host, and key-bearing path segments as redact terms", () => {
    expect(terms).toContain(keyedUrl);
    expect(terms).toContain("rpc.dwellir-example.com");
    expect(terms).toContain("sk-live-abc123def456xyz");
  });

  it("removes schemed URLs and every secret-adjacent term, then clamps", () => {
    expect(scrubText(`provider ${keyedUrl} throttled us`, terms, 200)).toBe(
      "provider [url] throttled us",
    );
    // Schemeless quote of "host/key" would sail past the URL regex alone.
    expect(
      scrubText("rpc.dwellir-example.com/sk-live-abc123def456xyz returned 429", terms, 200),
    ).toBe("[redacted]/[redacted] returned 429");
    expect(scrubText("x".repeat(300), terms, 200)).toHaveLength(200);
  });

  it("leaves ordinary alert copy intact", () => {
    expect(scrubText("indexer 250 blocks behind head", terms, 200)).toBe(
      "indexer 250 blocks behind head",
    );
  });
});

describe("lagPolicy", () => {
  it("derives indexer thresholds from the skip-ahead valve", () => {
    expect(indexerLagThresholds(1_500)).toEqual({ warnBlocks: 3_000, alertBlocks: 15_000 });
    expect(indexerLagThresholds(500)).toEqual({ warnBlocks: 1_000, alertBlocks: 5_000 });
  });

  it("derives explorer thresholds from the fast-forward band", () => {
    // EXPLORER_MAX_LAG_BLOCKS=5000 + EXPLORER_BACKFILL_BLOCKS=2000 → band 7000.
    expect(explorerLagThresholds(5_000, 2_000)).toEqual({ warnBlocks: 8_750, alertBlocks: 21_000 });
  });

  it("floors degenerate explorer configs so thresholds never go hair-trigger", () => {
    expect(explorerLagThresholds(0, 0)).toEqual({ warnBlocks: 1_250, alertBlocks: 3_000 });
  });
});

describe("nodeStatus — config-relative lag", () => {
  it("keeps the indexer healthy inside the skip-ahead valve's band and through sawtooth peaks", () => {
    const at = (behind: number | null) => data((d) => (d.indexer.blocksBehind = behind));
    expect(nodeStatus(at(0), "indexer")).toBe("ok");
    expect(nodeStatus(at(1_400), "indexer")).toBe("ok");
    expect(nodeStatus(at(3_000), "indexer")).toBe("ok"); // warn only ABOVE 2× valve
    expect(nodeStatus(at(3_001), "indexer")).toBe("warn");
    // The observed load-spike sawtooth peak: the valve self-heals this in
    // seconds — it must never read as critical.
    expect(nodeStatus(at(7_246), "indexer")).toBe("warn");
    expect(nodeStatus(at(15_000), "indexer")).toBe("warn");
    expect(nodeStatus(at(15_001), "indexer")).toBe("alert"); // the valve is losing
    expect(nodeStatus(at(null), "indexer")).toBe("ok");
  });

  it("treats the explorer's post-fast-forward band as healthy", () => {
    const at = (lag: number) => data((d) => (d.explorer.lag = lag));
    // The live-screenshot case: lag 5,048 with a 5000+2000 band is IN BAND.
    expect(nodeStatus(at(5_048), "explorer")).toBe("ok");
    expect(nodeStatus(at(7_000), "explorer")).toBe("ok");
    expect(nodeStatus(at(8_750), "explorer")).toBe("ok"); // band × 1.25 margin
    expect(nodeStatus(at(8_751), "explorer")).toBe("warn");
    expect(nodeStatus(at(21_000), "explorer")).toBe("warn");
    expect(nodeStatus(at(21_001), "explorer")).toBe("alert"); // 3× band
  });

  it("moves the thresholds when the config moves", () => {
    const d = buildWarRoomData(
      makeSnapshot((s) => {
        s.config.indexerSkipAheadBlocks = 500;
        s.config.explorerMaxLagBlocks = 0;
        s.config.explorerBackfillBlocks = 4_000;
      }),
    );
    expect(d.thresholds.indexer).toEqual({ warnBlocks: 1_000, alertBlocks: 5_000 });
    expect(d.thresholds.explorer).toEqual({ warnBlocks: 5_000, alertBlocks: 12_000 });
    d.indexer.blocksBehind = 1_200;
    expect(nodeStatus(d, "indexer")).toBe("warn");
  });

  it("reports a switched-off explorer role honestly", () => {
    const off = data((d) => {
      d.explorer.enabled = false;
      d.explorer.coreIndexerEnabled = false;
    });
    expect(nodeStatus(off, "explorer")).toBe("down");
  });
});

describe("nodeStatus — rpc and general", () => {
  it("warns the serving RPC card on CURRENT rate limiting and budget pressure", () => {
    expect(nodeStatus(data((d) => (d.rpc.rateLimitHitsPerMin = 2)), "rpc")).toBe("warn");
    expect(nodeStatus(data((d) => (d.rpc.budgetUsedActualPercent = 85)), "rpc")).toBe("warn");
    expect(nodeStatus(data((d) => (d.rpc.budgetUsedActualPercent = 104)), "rpc")).toBe("alert");
    expect(nodeStatus(data(), "rpc")).toBe("ok");
  });

  it("does NOT hold the card amber on cumulative since-boot counters alone", () => {
    // 500 historic 429s but none in the rolling window: recovered = nominal.
    const d = data((x) => {
      x.rpc.rateLimitHits = 500;
      x.rpc.totalErrors = 30;
    });
    expect(nodeStatus(d, "rpc")).toBe("ok");
  });

  it("keeps the archive node on standby until the endpoint reports the Nitro node", () => {
    expect(nodeStatus(data(), "archive")).toBe("standby");
    expect(nodeStatus(data((d) => (d.provider = "self-hosted-node")), "archive")).toBe("ok");
  });

  it("tints the web node from traffic pressure", () => {
    expect(nodeStatus(data((d) => (d.web.pressure = "high")), "web")).toBe("warn");
    expect(nodeStatus(data((d) => (d.web.pressure = "critical")), "web")).toBe("alert");
    expect(nodeStatus(data((d) => (d.web.pressure = "elevated")), "web")).toBe("ok");
  });

  it("escalates a node on critical alerts routed to it", () => {
    const d = data((x) => {
      x.alerts = [{ level: "critical", component: "process", message: "event loop stalled" }];
    });
    expect(nodeStatus(d, "indexer")).toBe("alert");
    // ...but only the owning node.
    expect(nodeStatus(d, "rpc")).toBe("ok");
  });

  it("keeps the quiet nodes nominal", () => {
    const d = data();
    expect(nodeStatus(d, "postgres")).toBe("ok");
    expect(nodeStatus(d, "redis")).toBe("ok");
    expect(nodeStatus(d, "browser")).toBe("ok");
  });
});

describe("alertsForNode", () => {
  it("routes alerts to the node that owns the component; unknown folds to indexer", () => {
    const d = data((x) => {
      x.alerts = [
        { level: "warn", component: "rpc", message: "429s" },
        { level: "info", component: "backfill", message: "catching up" },
        { level: "warn", component: "traffic", message: "flood" },
        { level: "warn", component: "swap", message: "failures" },
        { level: "warn", component: "explorer", message: "receipts" },
        { level: "warn", component: "mystery", message: "misc" },
      ];
    });
    expect(alertsForNode(d, "rpc").map((a) => a.message)).toEqual(["429s"]);
    expect(alertsForNode(d, "indexer").map((a) => a.message)).toEqual(["catching up", "misc"]);
    expect(alertsForNode(d, "web").map((a) => a.message)).toEqual(["flood", "failures"]);
    expect(alertsForNode(d, "explorer").map((a) => a.message)).toEqual(["receipts"]);
    expect(alertsForNode(d, "api")).toEqual([]);
  });

  it("routes rpc-component alerts onto whichever source card is serving", () => {
    const d = buildWarRoomData(
      makeSnapshot((s) => {
        s.config.rpcHost = WG_HOST;
        s.health.alerts = [{ level: "warn", component: "rpc", message: "rpc errors" }];
      }),
    );
    expect(activeSourceNode(d)).toBe("archive");
    expect(alertsForNode(d, "archive").map((a) => a.message)).toEqual(["rpc errors"]);
    expect(alertsForNode(d, "rpc")).toEqual([]);
    // ...and back to the hosted card once the breaker swings load onto it.
    d.sources.fallbackActive = true;
    expect(activeSourceNode(d)).toBe("rpc");
    expect(alertsForNode(d, "rpc").map((a) => a.message)).toEqual(["rpc errors"]);
    expect(alertsForNode(d, "archive")).toEqual([]);
  });
});

describe("statusLabel", () => {
  it("covers every status with an honest word", () => {
    expect(statusLabel("ok")).toBe("nominal");
    expect(statusLabel("warn")).toBe("degraded");
    expect(statusLabel("alert")).toBe("critical");
    expect(statusLabel("down")).toBe("unreachable");
    expect(statusLabel("standby")).toBe("standing by");
  });
});

describe("source rail", () => {
  it("primary mode: the archive node serves, the hosted endpoint sits on retainer", () => {
    const p = primaryPayload();
    expect(p.provider).toBe("self-hosted-node");
    expect(p.sources.primary).toBe("self-hosted-node");
    expect(p.sources.fallbackConfigured).toBe(true);
    expect(p.sources.fallbackActive).toBe(false);
    expect(p.nodes.archive.status).toBe("ok");
    expect(p.nodes.archive.statusText).toBe("primary");
    expect(p.nodes.rpc.status).toBe("standby");
    expect(p.nodes.rpc.statusText).toBe("on retainer");
    const e = activeEdges(p);
    expect(e["archive-indexer"]).toBe(true);
    expect(e["archive-explorer"]).toBe(true);
    expect(e["rpc-indexer"]).toBe(false);
    expect(e["rpc-explorer"]).toBe(false);
  });

  it("full failover: the hosted card is loudly active, the archive card reads failed over", () => {
    const p = primaryPayload((s) => {
      s.rpcFailover = {
        configured: true,
        fallbackActive: true,
        roles: [
          foRole("indexer", "fallback"),
          foRole("explorer", "fallback"),
          foRole("api", "fallback", { lastFailoverAt: T0 - 30_000 }),
        ],
      };
      s.rpc.callsPerMin = 30;
    });
    expect(p.sources.fallbackActive).toBe(true);
    expect(p.sources.fullFallback).toBe(true);
    expect(p.sources.mixed).toBe(false);
    // Degraded-by-redundancy: warn + the FAILOVER badge, never a false "critical"
    // on the endpoint that is KEEPING the product up.
    expect(p.nodes.rpc.status).toBe("warn");
    expect(p.nodes.rpc.statusText).toBe("failover active");
    expect(p.nodes.archive.status).toBe("alert");
    expect(p.nodes.archive.statusText).toBe("failed over");
    expect(p.sources.tripsTotal).toBe(3);
    expect(p.sources.lastFailoverAt).toBe(T0 - 30_000);
    const e = activeEdges(p);
    expect(e["rpc-indexer"]).toBe(true);
    expect(e["rpc-explorer"]).toBe(true);
    expect(e["archive-indexer"]).toBe(false);
    expect(e["archive-explorer"]).toBe(false);
  });

  it("mixed mode: both feeds carry load and per-role modes are exposed", () => {
    const p = primaryPayload((s) => {
      s.rpcFailover = {
        configured: true,
        fallbackActive: true,
        roles: [
          foRole("indexer", "fallback"),
          foRole("explorer", "primary"),
          foRole("api", "primary"),
        ],
      };
    });
    expect(p.sources.mixed).toBe(true);
    expect(p.sources.fullFallback).toBe(false);
    expect(p.nodes.archive.status).toBe("warn");
    expect(p.nodes.archive.statusText).toBe("partial failover");
    expect(p.nodes.rpc.status).toBe("warn");
    expect(p.nodes.rpc.statusText).toBe("failover active");
    expect(p.sources.roles.map((r) => `${r.role}:${r.mode}`)).toEqual([
      "indexer:fallback",
      "explorer:primary",
      "api:primary",
    ]);
    const e = activeEdges(p);
    expect(e["rpc-indexer"]).toBe(true);
    expect(e["archive-indexer"]).toBe(true);
  });

  it("carries recovery context for the panel (relative-time source data)", () => {
    const p = primaryPayload((s) => {
      s.rpcFailover = {
        configured: true,
        fallbackActive: false,
        roles: [
          foRole("indexer", "primary", {
            failoverCount: 2,
            lastFailoverAt: T0 - 3_600_000,
            lastRecoveryAt: T0 - 3_000_000,
          }),
          foRole("explorer", "primary"),
        ],
      };
    });
    expect(p.sources.lastFailoverAt).toBe(T0 - 3_600_000);
    expect(p.sources.lastRecoveryAt).toBe(T0 - 3_000_000);
    expect(p.sources.tripsTotal).toBe(2);
    expect(p.nodes.archive.statusText).toBe("primary");
  });

  it("legacy hosted-primary deployments keep the old story", () => {
    const p = buildWarRoomPayload(makeSnapshot());
    expect(p.provider).toBe("hosted");
    expect(p.nodes.rpc.statusText).toBe("nominal");
    expect(p.nodes.archive.status).toBe("standby");
    expect(p.nodes.archive.statusText).toBe("standing by");
  });
});

describe("edgeActivity", () => {
  function active(d: WarRoomData): string[] {
    return edgeActivity(d)
      .filter((e) => e.active)
      .map((e) => e.id);
  }

  it("is fully dormant on a quiet system", () => {
    expect(active(data())).toEqual([]);
  });

  it("drifts the hosted feeds only while calls flow through the hosted endpoint", () => {
    const d = data((x) => (x.rpc.callsPerMin = 30));
    expect(active(d)).toEqual(["rpc-indexer", "rpc-explorer"]);
  });

  it("hands the feeds to the archive node when it is the primary", () => {
    const d = data((x) => {
      x.provider = "self-hosted-node";
      x.rpc.callsPerMin = 30;
    });
    expect(active(d)).toEqual(["archive-indexer", "archive-explorer"]);
  });

  it("activates writes and serving edges from their own signals", () => {
    const d = data((x) => {
      x.indexer.swapsPerMin = 2;
      x.explorer.blocksPerMin = 40;
      x.api.requestsPerMin = 12;
      x.web.trafficPerMin = 60;
    });
    expect(active(d)).toEqual([
      "indexer-postgres",
      "explorer-postgres",
      "postgres-api",
      "api-web",
      "web-browser",
    ]);
    // Redis is always drawn dormant (no telemetry from it).
    const ids = edgeActivity(d).map((e) => e.id);
    expect(ids).toContain("redis-web");
    expect(ids).not.toContain("indexer-sqlite");
  });
});

describe("shared schematic definition", () => {
  it("page markup contains exactly the shared node and edge ids — no hand-sync", () => {
    for (const n of WARROOM_NODES) {
      expect(WARROOM_HTML).toContain(`data-node="${n.id}"`);
    }
    for (const e of WARROOM_EDGES) {
      expect(WARROOM_HTML).toContain(`data-edge="${e.id}"`);
    }
    // Set equality (CSS selectors and client JS also mention the attributes,
    // so match full values and dedupe rather than counting raw prefixes).
    const nodeIds = new Set([...WARROOM_HTML.matchAll(/data-node="([\w-]+)"/g)].map((m) => m[1]));
    expect([...nodeIds].sort()).toEqual([...WARROOM_NODE_IDS].sort());
    const edgeIds = new Set([...WARROOM_HTML.matchAll(/data-edge="([\w-]+)"/g)].map((m) => m[1]));
    expect([...edgeIds].sort()).toEqual(WARROOM_EDGES.map((e) => e.id).sort());
  });

  it("payload statuses and edge flags cover the shared definition exactly", () => {
    const payload = buildWarRoomPayload(makeSnapshot());
    expect(Object.keys(payload.nodes).sort()).toEqual([...WARROOM_NODE_IDS].sort());
    expect(payload.edges.map((e) => e.id)).toEqual(WARROOM_EDGES.map((e) => e.id));
  });

  it("edges reference only defined nodes", () => {
    const ids = new Set<string>(WARROOM_NODE_IDS);
    for (const e of WARROOM_EDGES) {
      expect(ids.has(e.from)).toBe(true);
      expect(ids.has(e.to)).toBe(true);
    }
  });
});

describe("fleet roster and box attribution", () => {
  it("assigns every map node a machine and keeps the two-box split honest", () => {
    for (const n of WARROOM_NODES) {
      expect(["node VM", "box B", "vendor", "anywhere"]).toContain(n.box);
    }
    const byId = Object.fromEntries(WARROOM_NODES.map((n) => [n.id, n.box]));
    // The 2026-08-25 move: indexer lives WITH the archive node; stores and
    // serving stay on box B. A failing expectation here means the topology
    // changed — update NODE_DEFS deliberately, not this test.
    expect(byId.indexer).toBe("node VM");
    expect(byId.archive).toBe("node VM");
    expect(byId.explorer).toBe("box B");
    expect(byId.postgres).toBe("box B");
    expect(byId.api).toBe("box B");
    expect(byId.web).toBe("box B");
  });

  it("ships the roster in the payload with jobs and staleness intact", () => {
    const p = buildWarRoomPayload(makeSnapshot());
    expect(p.roster).toHaveLength(2);
    const ix = p.roster.find((r) => r.role === "indexer");
    expect(ix?.box).toBe("node VM");
    expect(ix?.host).toBe("nitro-node-vm");
    expect(ix?.jobs).toContain("LaunchLogoJob");
    expect(ix?.stale).toBe(false);
  });

  it("scrubs secret-bearing strings out of roster fields like all other copy", () => {
    const keyedUrl = "https://rpc.dwellir-example.com/sk-live-abc123def456xyz";
    const p = buildWarRoomPayload(
      makeSnapshot((s) => {
        s.config.rpcHost = keyedUrl;
        s.roster.roles[0] = {
          ...s.roster.roles[0],
          host: `host-${keyedUrl}`,
          jobs: [`Job-${keyedUrl}`],
        };
      }),
    );
    const json = JSON.stringify(p.roster);
    expect(json).not.toContain("sk-live-abc123def456xyz");
    expect(json).not.toContain("dwellir-example.com");
  });

  it("no longer draws the SQLite node — the rollback file is a postgres detail", () => {
    expect(WARROOM_NODE_IDS).not.toContain("sqlite");
    expect(WARROOM_EDGES.map((e) => e.id)).not.toContain("indexer-sqlite");
    const p = buildWarRoomPayload(makeSnapshot());
    expect(p.stores.sqliteBytes).toBe(42_000_000);
  });
});

describe("buildWarRoomPayload", () => {
  it("covers every map node with a status, label, and routed alerts", () => {
    const payload = buildWarRoomPayload(makeSnapshot(), 123);
    expect(payload.generatedAt).toBe(123);
    for (const id of WARROOM_NODE_IDS) {
      expect(payload.nodes[id]).toBeDefined();
      if (id !== "rpc" && id !== "archive") {
        expect(payload.nodes[id].statusText).toBe(statusLabel(payload.nodes[id].status));
      }
    }
    expect(payload.nodes.archive.status).toBe("standby");
    expect(payload.provider).toBe("hosted");
    expect(payload.thresholds.indexer.warnBlocks).toBe(3_000);
    expect(payload.thresholds.explorer.alertBlocks).toBe(21_000);
  });

  it("flips the archive slot live from the loopback endpoint", () => {
    const payload = buildWarRoomPayload(
      makeSnapshot((s) => (s.config.rpcHost = "127.0.0.1:8547")),
    );
    expect(payload.provider).toBe("self-hosted-node");
    expect(payload.nodes.archive.status).toBe("ok");
    expect(payload.edges.find((e) => e.id === "archive-indexer")?.active).toBe(true);
  });

  it("maps table counts and headline numbers from the snapshot", () => {
    const payload = buildWarRoomPayload(makeSnapshot());
    expect(payload.stores.dexTables).toContainEqual({ table: "swaps", rows: 12_345 });
    expect(payload.stores.explorerTables).toContainEqual({ table: "transactions", rows: 900_000 });
    expect(payload.stores.dexBackend).toBe("postgres");
    expect(payload.api.tokens).toBe(100);
    expect(payload.web.pressure).toBe("normal");
    expect(payload.chainId).toBe(4663);
  });

  it("routes alert copy onto the owning node", () => {
    const payload = buildWarRoomPayload(
      makeSnapshot((s) => {
        s.health.alerts = [{ level: "critical", component: "rpc", message: "budget exceeded" }];
      }),
    );
    expect(payload.nodes.rpc.status).toBe("alert");
    expect(payload.nodes.rpc.alerts).toEqual([{ level: "critical", message: "budget exceeded" }]);
    expect(payload.nodes.indexer.alerts).toEqual([]);
  });

  it("NEVER forwards the raw keyed RPC endpoint — anywhere in the payload", () => {
    const keyedUrl = "https://rpc.dwellir-example.com/sk-live-abc123def456xyz";
    const payload = buildWarRoomPayload(
      makeSnapshot((s) => {
        // The URL-parse fallback path: rpcHost carries the raw keyed URL.
        s.config.rpcHost = keyedUrl;
        // Hostile-ish inputs quoting the secret with and without a scheme.
        s.health.alerts = [
          { level: "warn", component: "rpc", message: `provider ${keyedUrl} throttled` },
          {
            level: "warn",
            component: "rpc",
            message: "rpc.dwellir-example.com/sk-live-abc123def456xyz refused",
          },
        ];
        s.backfill.tasks = [
          {
            id: "t1",
            category: "ingestion",
            label: "history walk",
            description: "walks history",
            status: "running",
            progressPercent: 40,
            current: 4,
            total: 10,
            detail: `retrying via ${keyedUrl}`,
            etaSec: 60,
          },
        ];
        s.rpc.byOp = [{ label: keyedUrl, count: 5, errors: 0, avgMs: 10 }];
        // The breaker's trip reason can quote the failing endpoint's error.
        s.rpcFailover = {
          configured: true,
          fallbackActive: true,
          roles: [
            foRole("indexer", "fallback", {
              lastFailoverReason: `getLogs failed via ${keyedUrl}`,
            }),
          ],
        };
      }),
    );
    const json = JSON.stringify(payload);
    expect(json).not.toContain("sk-live-abc123def456xyz");
    expect(json).not.toContain("dwellir-example.com");
    expect(json).not.toContain(keyedUrl);
    // The endpoint is reduced to a label; the scrubbed strings survive as copy.
    expect(payload.provider).toBe("hosted");
    expect(payload.nodes.rpc.alerts[0].message).toContain("[url]");
    expect(payload.indexer.backfillTasks[0].detail).toContain("[url]");
    expect(payload.sources.lastFailoverReason).toContain("[url]");
  });
});

/* ------------------------------ chain state --------------------------------- */

/** 2026-09-30 ~23:12Z, the live numbers: node re-executing, both tails parked above it. */
const NOW_0930 = 1_790_809_917_000;
const SYNC_0930: SyncStatus = {
  blockNum: 71_981_746,
  consensusMaxMessageCount: 76_900_015,
  executionSyncTarget: 76_900_006,
  messageOfLastBlock: 71_981_746,
};

function chainFixture(opts: {
  dexWatermark?: number;
  explorerWatermark?: number;
  sync?: SyncStatus | false;
  headTs?: number;
  headUnchangedMs?: number;
  dexStalledMs?: number | null;
  failoverReason?: string | null;
  probeError?: string | null;
} = {}): ChainCatchUpMetrics {
  const node = deriveNodeState({
    nowMs: NOW_0930,
    sync: opts.sync ?? SYNC_0930,
    blockNumber: opts.sync === false ? SYNC_0930.blockNum : null,
    sampledAt: NOW_0930,
    failingSince: null,
    lastGood: null,
    headTs: opts.headTs ?? 1_790_314_539,
    headUnchangedMs: opts.headUnchangedMs ?? 15_000,
    execBlocksPerSec: 45.8,
    chainBlocksPerSec: 10,
    probeError: opts.probeError ?? null,
  });
  const pipe = (id: "dex" | "explorer", watermark: number, stalledMs: number | null): PipelineSyncMetrics =>
    derivePipelineState({
      id,
      nowMs: NOW_0930,
      watermark,
      node,
      sourceMode: "primary",
      confirmations: 40,
      coreIndexerEnabled: true,
      commitStalledMs: stalledMs,
      committedBlocksPerMin: 0,
      lastCommitAt: NOW_0930 - 26 * 60_000,
      lastFailoverAt: opts.failoverReason ? NOW_0930 - 56 * 60_000 : null,
      lastFailoverReason: opts.failoverReason ?? null,
    });
  const dex = pipe("dex", opts.dexWatermark ?? 76_875_262, opts.dexStalledMs ?? 0);
  const explorer = pipe("explorer", opts.explorerWatermark ?? 76_884_269, 0);
  const ledger = deriveGapLedgerState({
    nowMs: NOW_0930,
    summary: {
      pendingRanges: 1_165,
      pendingBlocks: 8_444_395,
      parkedRanges: 428,
      parkedBlocks: 1_703_816,
      oldestPendingFrom: 66_580_843,
      newestPendingTo: 76_875_262,
      drainableBlocks: 3_550_879,
      blockedBlocks: 4_893_516,
    },
    summaryAt: NOW_0930,
    drainBlocksPerMin: 250,
    replayBlocksPerMin: 250,
    lastChunkAt: NOW_0930 - 10_000,
    replayStartedAt: NOW_0930 - 25 * 60_000,
    hold: null,
  });
  const roles = [
    deriveSourceState({
      nowMs: NOW_0930,
      role: "indexer",
      mode: "primary",
      since: NOW_0930 - 25 * 60_000,
      updatedAt: NOW_0930,
      stale: false,
      lastFailoverReason: opts.failoverReason ?? null,
      primaryKind: "self-hosted-node",
      nodeState: node.state,
      nodeBehindTip: node.behindTip,
    }),
  ];
  return {
    node,
    pipelines: { dex, explorer },
    gaps: { dex: ledger, explorer: null, replay: null },
    sources: { roles, anyFallback: false, anyReset: false },
    listings: null,
    windows: knownWindowsAt(NOW_0930),
    summary: summarizeChain({ node, pipelines: [dex, explorer], gaps: [ledger], sources: roles }),
  };
}

function chainPayload(chain: ChainCatchUpMetrics, mutate?: (s: MetricsSnapshot) => void) {
  return buildWarRoomPayload(
    makeSnapshot((s) => {
      s.config.rpcHost = WG_HOST;
      s.chain = chain;
      mutate?.(s);
    }),
  );
}

describe("chain state on the map", () => {
  it("whitelists the chain block field by field — sentences, numbers, words, no extras", () => {
    const p = chainPayload(chainFixture());
    expect(p.chain).not.toBeNull();
    const c = p.chain!;
    expect(Object.keys(c).sort()).toEqual(
      ["archiveSlots", "gaps", "node", "pipelines", "sources", "summary", "windows"].sort(),
    );
    expect(c.node).toMatchObject({ state: "catching-up", word: "re-executing", executedHead: 71_981_746 });
    expect(c.node).not.toHaveProperty("tipRaw");
    expect(c.pipelines.dex).toMatchObject({ state: "parked-above-node", word: "parked above node" });
    expect(c.pipelines.dex.sentence).toContain("AHEAD of the node's executed head");
    expect(c.pipelines.dex).not.toHaveProperty("parkedReason");
    expect(c.gaps.dex).toMatchObject({ state: "draining", pendingBlocks: 8_444_395, blockedBlocks: 4_893_516 });
    expect(c.sources).toEqual([
      { role: "indexer", state: "primary", text: "indexer — node (primary)" },
    ]);
    expect(c.windows.map((w) => w.id)).toEqual(["host-snapshot", "pg-dump"]);
    expect(c.summary.headline).toBe(chainFixture().summary.headline);
  });

  it("archive card: node words for status text and the two stat strings", () => {
    const reexec = chainPayload(chainFixture());
    expect(reexec.nodes.archive).toMatchObject({ status: "warn", statusText: "re-executing" });
    expect(reexec.chain!.archiveSlots).toEqual({
      executed: "executed 71,981,746",
      tip: "tip 76,900,006 · 45.8 blk/s",
    });
    const frozen = chainPayload(chainFixture({ headUnchangedMs: 5 * 60_000 }));
    expect(frozen.nodes.archive).toMatchObject({ status: "alert", statusText: "frozen" });
    const following = chainPayload(
      chainFixture({ sync: false, headTs: Math.floor(NOW_0930 / 1000) - 2, dexWatermark: 71_981_740 }),
    );
    expect(following.nodes.archive).toMatchObject({ status: "ok", statusText: "following" });
    // A failover still outranks the node word.
    const failedOver = chainPayload(chainFixture(), (s) => {
      s.rpcFailover = { configured: true, fallbackActive: true, roles: [foRole("indexer", "fallback")] };
    });
    expect(failedOver.nodes.archive.statusText).toBe("failed over");
  });

  it("ingest roles say what the pipeline is doing instead of nominal", () => {
    const H = 71_981_746;
    const fresh = Math.floor(NOW_0930 / 1000) - 2;
    const cases: Array<[string, ChainCatchUpMetrics, PipelineState, string, string]> = [
      ["parked", chainFixture(), "parked-above-node", "warn", "parked above node"],
      [
        "live",
        chainFixture({ sync: false, headTs: fresh, dexWatermark: H - 10 }),
        "live",
        "ok",
        "live",
      ],
      ["waiting on node", chainFixture({ dexWatermark: H - 10 }), "waiting-on-node", "ok", "waiting on node"],
      ["catching up in band", chainFixture({ dexWatermark: H - 2_000 }), "catching-up", "ok", "catching up"],
      ["catching up past warn", chainFixture({ dexWatermark: H - 5_000 }), "catching-up", "warn", "catching up"],
      [
        "stalled",
        chainFixture({ dexWatermark: H - 5_000, dexStalledMs: 4 * 60_000 }),
        "stalled",
        "alert",
        "stalled",
      ],
    ];
    for (const [name, chain, state, status, text] of cases) {
      const p = chainPayload(chain);
      expect(p.chain!.pipelines.dex.state, name).toBe(state);
      expect(p.nodes.indexer.status, name).toBe(status);
      expect(p.nodes.indexer.statusText, name).toBe(text);
    }
    // The explorer card follows its own pipeline.
    expect(chainPayload(chainFixture()).nodes.explorer.statusText).toBe("parked above node");
  });

  it("a routed alert worse than the pipeline state leads the status text", () => {
    const fresh = Math.floor(NOW_0930 / 1000) - 2;
    const d = buildWarRoomData(
      makeSnapshot((s) => {
        s.config.rpcHost = WG_HOST;
        s.chain = chainFixture({ sync: false, headTs: fresh, dexWatermark: 71_981_740 });
        s.health.alerts = [{ level: "critical", component: "process", message: "event loop stalled" }];
      }),
    );
    expect(nodeStatus(d, "indexer")).toBe("alert");
    expect(ingestStatusText(d, "indexer", "alert")).toBe("critical · live");
  });

  it("snapshots without a chain block keep the legacy lag tints and words", () => {
    const p = buildWarRoomPayload(makeSnapshot());
    expect(p.chain).toBeNull();
    expect(p.nodes.indexer.statusText).toBe("nominal");
  });

  it("flags whether indexer writes are the live tail or gap replay", () => {
    const mode = (live: number | undefined, replay: number | undefined) =>
      edgeActivity(
        data((x) => {
          x.indexer.blocksPerMin = (live ?? 0) + (replay ?? 0);
          x.indexer.liveBlocksPerMin = live ?? null;
          x.indexer.replayBlocksPerMin = replay ?? null;
        }),
      );
    const ip = (flags: ReturnType<typeof edgeActivity>) => flags.find((e) => e.id === "indexer-postgres");
    expect(ip(mode(600, 250))).toMatchObject({ active: true, mode: "live" });
    expect(ip(mode(0, 250))).toMatchObject({ active: true, mode: "replay" });
    expect(ip(mode(0, 0))).toMatchObject({ active: false, mode: null });
    expect(ip(mode(undefined, undefined))?.mode).toBeNull();
    // Only that edge carries a mode.
    expect(mode(600, 0).filter((e) => "mode" in e).map((e) => e.id)).toEqual(["indexer-postgres"]);
  });

  it("NEVER forwards an endpoint URL through the chain block", () => {
    const keyedUrl = "https://rpc.dwellir-example.com/sk-live-abc123def456xyz";
    const chain = chainFixture({
      failoverReason: `call: read ECONNRESET at ${keyedUrl}`,
      probeError: `eth_blockNumber: connect ECONNREFUSED rpc.dwellir-example.com/sk-live-abc123def456xyz`,
    });
    // Hostile copy in every free-text field the block forwards.
    chain.summary.headline = `headline via ${keyedUrl}`;
    chain.gaps.dex.sentence = `${chain.gaps.dex.sentence} ${keyedUrl}`;
    chain.sources.roles[0].text = `indexer — ${keyedUrl}`;
    const p = buildWarRoomPayload(
      makeSnapshot((s) => {
        s.config.rpcHost = keyedUrl;
        s.chain = chain;
      }),
    );
    const json = JSON.stringify(p.chain);
    expect(json).not.toContain("sk-live-abc123def456xyz");
    expect(json).not.toContain("dwellir-example.com");
    expect(p.chain!.pipelines.dex.sentence).toContain("[url]");
    expect(p.chain!.node.probeError).toContain("[redacted]");
  });
});

/* ------------------------- the page renders the chain ------------------------ */

/*
 * The page's inline script run for real (test/warroomPageHarness.ts) against
 * the payload of a real snapshot build — the 09-30 shape: the node
 * re-executing, both tails parked ~4.9M blocks above it.
 */
describe("war room page — chain state", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(HARNESS_T0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function payload0930(mutate?: (p: ReturnType<typeof buildWarRoomPayload>) => void) {
    const p = buildWarRoomPayload(await makeHarness().seam.buildSnapshot(), HARNESS_T0);
    mutate?.(p);
    return JSON.parse(JSON.stringify(p)) as ReturnType<typeof buildWarRoomPayload>;
  }

  it("the ingest panels print the node, pipeline, history-owed and source sentences verbatim", async () => {
    const p = await payload0930();
    const c = p.chain!;
    const page = await renderWarroom(p);
    expect(page.failed()).toBe(false);
    const ix = page.open("indexer");
    for (const s of [
      c.node.sentence,
      c.pipelines.dex.sentence,
      c.gaps.dex.sentence,
      c.sources.find((r) => r.role === "indexer")!.text,
    ]) {
      expect(s.length).toBeGreaterThan(0);
      expect(ix).toContain(`<p class="pnote">${escHtml(s)}</p>`);
    }
    expect(ix).toContain(escHtml(c.node.numbers!));
    expect(ix).toContain('<b class="warn">parked above node</b>');
    const ex = page.open("explorer");
    for (const s of [
      c.node.sentence,
      c.pipelines.explorer!.sentence,
      c.gaps.explorer!.sentence,
      c.sources.find((r) => r.role === "explorer")!.text,
    ]) {
      expect(ex).toContain(`<p class="pnote">${escHtml(s)}</p>`);
    }
    // The archive panel: the node and every role's source.
    const arc = page.open("archive");
    expect(arc).toContain(escHtml(c.node.sentence));
    for (const r of c.sources) expect(arc).toContain(escHtml(r.text));
  });

  it("a payload without the chain block says so in the panel and keeps the legacy card numbers", async () => {
    const p = await payload0930((x) => {
      x.chain = null;
      x.indexer.blocksBehind = 1_234;
    });
    const page = await renderWarroom(p);
    expect(page.failed()).toBe(false);
    expect(page.open("indexer")).toContain("Chain state not in this snapshot (older build).");
    expect(page.el("v-ix-behind").textContent).toBe("1,234");
    expect(page.el("l-ix-behind").textContent).toBe("behind");
    expect(page.el("v-arc-exec").textContent).toBe("—");
  });

  it("draws gap-replay writes on indexer-postgres static, and the live tail flowing", async () => {
    expect(WARROOM_HTML).toMatch(/\.flow\.on\.replay \{[^}]*animation: none;/);
    const withMode = async (active: boolean, mode: "live" | "replay" | null) => {
      const p = await payload0930((x) => {
        x.edges = x.edges.map((e) => (e.id === "indexer-postgres" ? { id: e.id, active, mode } : e));
      });
      return (await renderWarroom(p)).edge("indexer-postgres").classes;
    };
    const replay = await withMode(true, "replay");
    expect(replay.has("on") && replay.has("replay")).toBe(true);
    const live = await withMode(true, "live");
    expect(live.has("on")).toBe(true);
    expect(live.has("replay")).toBe(false);
    const idle = await withMode(false, null);
    expect(idle.has("on") || idle.has("replay")).toBe(false);
  });

  it("the archive card shows the node word and both archive slots", async () => {
    const p = await payload0930();
    const page = await renderWarroom(p);
    expect(page.el("v-arc-exec").textContent).toBe(p.chain!.archiveSlots.executed);
    expect(page.el("v-arc-exec").textContent).toBe(`executed ${NODE_HEAD.toLocaleString("en-US")}`);
    expect(page.el("v-arc-tip").textContent).toBe(p.chain!.archiveSlots.tip);
    expect(page.el("v-arc-tip").textContent).toMatch(/^tip 76,900,006/);
    expect(page.el("v-arc-node").textContent).toBe("re-executing");
    expect(page.el("v-arc-node").className).toBe("warn");
    // The page markup carries the slots, and the hosted-primary map leaves them blank.
    expect(WARROOM_HTML).toContain('id="v-arc-exec"');
    const hosted = await renderWarroom(await payload0930((x) => (x.provider = "hosted")));
    expect(hosted.el("v-arc-exec").textContent).toBe("—");
    expect(hosted.el("v-arc-node").textContent).toBe("—");
  });

  it("never shows the vsSource clamp's bare 0 for a parked or waiting tail", async () => {
    const p = await payload0930();
    expect(p.indexer.blocksBehind).toBe(0);
    expect(p.explorer.lag).toBe(0);
    const page = await renderWarroom(p);
    expect(page.el("l-ix-behind").textContent).toBe("vs node");
    expect(page.el("v-ix-behind").textContent).toBe(`-${(DEX_WATERMARK - NODE_HEAD).toLocaleString("en-US")}`);
    expect(page.el("v-ix-behind").className).toBe("warn");
    expect(page.el("l-ex-lag").textContent).toBe("vs node");
    expect(page.el("v-ex-lag").textContent).toBe(`-${(EXPLORER_WATERMARK - NODE_HEAD).toLocaleString("en-US")}`);
    expect(page.open("indexer")).toContain(
      `<span>Vs node head</span><b class="warn">-${(DEX_WATERMARK - NODE_HEAD).toLocaleString("en-US")}</b>`,
    );

    const waiting = await renderWarroom(
      await payload0930((x) => {
        x.chain!.pipelines.dex = { ...x.chain!.pipelines.dex, state: "waiting-on-node", word: "waiting on node", vsNode: 3 };
      }),
    );
    expect(waiting.el("v-ix-behind").textContent).toBe("+3");
    expect(waiting.el("l-ix-behind").textContent).toBe("vs node");

    // A live or catching-up tail keeps the lag against its source.
    const live = await renderWarroom(
      await payload0930((x) => {
        x.chain!.pipelines.dex = { ...x.chain!.pipelines.dex, state: "live", word: "live" };
        x.indexer.blocksBehind = 12;
      }),
    );
    expect(live.el("l-ix-behind").textContent).toBe("behind");
    expect(live.el("v-ix-behind").textContent).toBe("12");

    // With no distance to the node known, the state word stands in.
    const off = await renderWarroom(
      await payload0930((x) => {
        x.chain!.pipelines.explorer = { ...x.chain!.pipelines.explorer!, state: "off", word: "off", vsNode: null };
      }),
    );
    expect(off.el("v-ex-lag").textContent).toBe("off");
  });
});
