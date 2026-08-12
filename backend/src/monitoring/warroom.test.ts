import { describe, expect, it } from "vitest";

import type { MetricsSnapshot } from "./types";
import {
  alertsForNode,
  buildWarRoomData,
  buildWarRoomPayload,
  deriveRpcProvider,
  edgeActivity,
  nodeStatus,
  redactTermsFor,
  scrubText,
  statusLabel,
  WARROOM_NODE_IDS,
  type WarRoomData,
} from "./warroom";

/* --------------------------------- fixture ---------------------------------- */

/** A complete, quiet snapshot (no flow, no alerts); override per test. */
function makeSnapshot(mutate?: (s: MetricsSnapshot) => void): MetricsSnapshot {
  const s: MetricsSnapshot = {
    timestamp: 1_700_000_000_000,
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
    rpc: { totalCalls: 0, totalErrors: 0, rateLimitHits: 0, callsPerMin: 0, avgMs: 0, byOp: [] },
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
    api: { totalRequests: 0, totalErrors: 0, requestsPerMin: 0, avgLatencyMs: 0, byRoute: [] },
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

/* ---------------------------------- tests ----------------------------------- */

describe("deriveRpcProvider", () => {
  it("labels the loopback Nitro node as self-hosted, everything else as hosted", () => {
    expect(deriveRpcProvider("rpc.example-provider.com")).toBe("hosted");
    expect(deriveRpcProvider("https://rpc.example.com/sk-live-key")).toBe("hosted");
    expect(deriveRpcProvider("127.0.0.1:8547")).toBe("self-hosted-node");
    expect(deriveRpcProvider("http://localhost:8547")).toBe("self-hosted-node");
    expect(deriveRpcProvider("LOCALHOST:8547")).toBe("self-hosted-node");
    expect(deriveRpcProvider("[::1]:8547")).toBe("self-hosted-node");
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

describe("nodeStatus", () => {
  it("mirrors the backend lag thresholds for the indexer (warn >100, alert >5000)", () => {
    const at = (behind: number | null) => data((d) => (d.indexer.blocksBehind = behind));
    expect(nodeStatus(at(0), "indexer")).toBe("ok");
    expect(nodeStatus(at(100), "indexer")).toBe("ok");
    expect(nodeStatus(at(101), "indexer")).toBe("warn");
    expect(nodeStatus(at(5000), "indexer")).toBe("warn");
    expect(nodeStatus(at(5001), "indexer")).toBe("alert");
    expect(nodeStatus(at(null), "indexer")).toBe("ok");
  });

  it("applies the same lag thresholds to the explorer", () => {
    const at = (lag: number) => data((d) => (d.explorer.lag = lag));
    expect(nodeStatus(at(50), "explorer")).toBe("ok");
    expect(nodeStatus(at(101), "explorer")).toBe("warn");
    expect(nodeStatus(at(9000), "explorer")).toBe("alert");
  });

  it("reports a switched-off explorer role honestly", () => {
    const off = data((d) => {
      d.explorer.enabled = false;
      d.explorer.coreIndexerEnabled = false;
    });
    expect(nodeStatus(off, "explorer")).toBe("down");
  });

  it("warns the RPC node on rate limiting and on budget pressure", () => {
    expect(nodeStatus(data((d) => (d.rpc.rateLimitHits = 3)), "rpc")).toBe("warn");
    expect(nodeStatus(data((d) => (d.rpc.budgetUsedActualPercent = 85)), "rpc")).toBe("warn");
    expect(nodeStatus(data((d) => (d.rpc.budgetUsedActualPercent = 104)), "rpc")).toBe("alert");
    expect(nodeStatus(data(), "rpc")).toBe("ok");
  });

  it("keeps the archive node on standby until the endpoint reports loopback:8547", () => {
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
    expect(nodeStatus(d, "sqlite")).toBe("ok");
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

  it("hands the feeds to the archive node when it goes live", () => {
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
    // The sqlite watermark trickle and redis are always drawn dormant.
    const ids = edgeActivity(d).map((e) => e.id);
    expect(ids).toContain("indexer-sqlite");
    expect(ids).toContain("redis-web");
  });
});

describe("buildWarRoomPayload", () => {
  it("covers every map node with a status, label, and routed alerts", () => {
    const payload = buildWarRoomPayload(makeSnapshot(), 123);
    expect(payload.generatedAt).toBe(123);
    for (const id of WARROOM_NODE_IDS) {
      expect(payload.nodes[id]).toBeDefined();
      expect(payload.nodes[id].statusText).toBe(statusLabel(payload.nodes[id].status));
    }
    expect(payload.nodes.archive.status).toBe("standby");
    expect(payload.provider).toBe("hosted");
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
  });
});
