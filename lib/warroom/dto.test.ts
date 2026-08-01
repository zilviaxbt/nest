import { describe, expect, it } from "vitest";

import { buildWarRoomSnapshot, deriveRpcProvider } from "./dto";

const SECRET = "sk-live-9f8e7d6c5b4a";
const KEYED_RPC_URL = `https://api-nest-4663.n.dwellir.com/${SECRET}`;

/**
 * A monitor payload shaped like the backend's MetricsSnapshot, deliberately
 * seeded with the keyed RPC URL in every string field an upstream could
 * realistically leak it through (config fallback path, alert message, task
 * detail, op label). The DTO must forward NONE of it.
 */
function fakeMonitorWithSecrets(): Record<string, unknown> {
  return {
    timestamp: 1_700_000_000_000,
    health: {
      status: "degraded",
      score: 72,
      alerts: [
        {
          level: "warn",
          component: "rpc",
          message: `RPC endpoint ${KEYED_RPC_URL} returned 429s`,
        },
        { level: "info", component: "backfill", message: "Historical ingestion in progress" },
      ],
    },
    config: {
      chainId: 4663,
      // The monitor's URL-parse fallback keeps the RAW keyed URL here.
      rpcHost: KEYED_RPC_URL,
      apiPort: 4000,
      monitorPort: 9090,
      rpcMaxRps: 20,
      dexDbBackend: "postgres",
    },
    process: { pid: 123, uptimeSec: 86_400, cpuPercent: 12.5, memory: { rssBytes: 512_000_000 } },
    storage: { databasePath: `/var/lib/nest/${SECRET}.db`, databaseBytes: 42_000_000 },
    database: { tokens: 1500, pairs: 800, swaps: 2_500_000, swapArchive: 9_000_000 },
    indexer: {
      chainId: 4663,
      chainHead: 1_000_000,
      lastProcessedBlock: 999_990,
      blocksBehind: 10,
      synced: true,
    },
    ingestion: { swapsPerMin: 120, blocksPerMin: 700 },
    backfill: {
      activeCount: 1,
      allComplete: false,
      tasks: [
        {
          id: "fee-tier",
          category: "metadata",
          label: "v3 fee-tier backfill",
          description: "secret-free description",
          status: "running",
          progressPercent: 3.9,
          current: 39,
          total: 1000,
          detail: `fetching via ${KEYED_RPC_URL}`,
          etaSec: 5400,
        },
      ],
    },
    explorer: {
      enabled: true,
      dbBackend: "postgres",
      chainHead: 1_000_000,
      indexedBlock: 999_900,
      blocksBehind: 100,
      blocksPerMin: 650,
      receiptsMissing: 12,
      history: { progressPercent: 88.5 },
      relationships: { blocksBehind: 40 },
      counts: { blocks: 900_000, transactions: 4_000_000 },
    },
    rpc: {
      totalCalls: 1_000_000,
      totalErrors: 12,
      rateLimitHits: 0,
      callsPerMin: 300,
      avgMs: 45,
      byOp: [{ label: `getLogs ${KEYED_RPC_URL}`, count: 500_000, errors: 3, avgMs: 60 }],
    },
    rpcUsage: {
      monthlyCap: 25_000_000,
      budgetUsedPercent: 41.2,
      budgetUsedActualPercent: 17.3,
    },
    api: { totalRequests: 90_000, totalErrors: 4, requestsPerMin: 200, avgLatencyMs: 35 },
    trafficOps: {
      pressure: "normal",
      errorRatePercent: 0.4,
      rates: { requestsPerMin: 850 },
    },
  };
}

describe("buildWarRoomSnapshot redaction", () => {
  it("never forwards the keyed RPC URL, the secret, or raw config", () => {
    const snapshot = buildWarRoomSnapshot({
      monitor: fakeMonitorWithSecrets(),
      stats: null,
      explorerHealth: null,
      apiHealth: null,
      now: 1,
    });

    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain(SECRET);
    expect(serialized).not.toContain("dwellir");
    expect(serialized).not.toContain("https://");
    // Raw config fields must not ride along under any name.
    expect(serialized).not.toContain("rpcHost");
    expect(serialized).not.toContain("apiPort");
    expect(serialized).not.toContain("databasePath");

    // The derived, safe facts DO come through.
    expect(snapshot.rpc.provider).toBe("hosted");
    expect(snapshot.rpc.monthlyCapped).toBe(true);
    expect(snapshot.chainId).toBe(4663);
  });

  it("scrubs URLs from alert messages, task details, and op labels", () => {
    const snapshot = buildWarRoomSnapshot({
      monitor: fakeMonitorWithSecrets(),
      stats: null,
      explorerHealth: null,
      apiHealth: null,
      now: 1,
    });

    expect(snapshot.alerts[0].message).toBe("RPC endpoint [url] returned 429s");
    expect(snapshot.indexer.backfillTasks[0].detail).toBe("fetching via [url]");
    expect(snapshot.rpc.byOp[0].label).toBe("getLogs [url]");
  });

  it("redacts the RPC host even when it appears WITHOUT a scheme", () => {
    // The scheme regex alone misses "host.example/sk-…" quoted in an alert.
    // safeText is armed with the monitor's own rpcHost, so any occurrence of
    // that host — schemed or bare — is scrubbed from every forwarded string.
    const monitor = fakeMonitorWithSecrets();
    const health = monitor.health as {
      alerts: Array<{ level: string; component: string; message: string }>;
    };
    health.alerts.push({
      level: "warn",
      component: "rpc",
      // The BARE host from the keyed URL — no scheme, so the URL regex alone
      // would forward it untouched.
      message: `slow responses from api-nest-4663.n.dwellir.com/${SECRET} today`,
    });

    const snapshot = buildWarRoomSnapshot({
      monitor,
      stats: null,
      explorerHealth: null,
      apiHealth: null,
      now: 1,
    });

    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain(SECRET);
    expect(serialized).not.toContain("dwellir");
    const last = snapshot.alerts[snapshot.alerts.length - 1];
    expect(last.message).toContain("[redacted]");
  });
});

describe("deriveRpcProvider", () => {
  it("labels loopback :8547 as the self-hosted node", () => {
    expect(deriveRpcProvider("127.0.0.1:8547")).toBe("self-hosted-node");
    expect(deriveRpcProvider("http://127.0.0.1:8547")).toBe("self-hosted-node");
    expect(deriveRpcProvider("localhost:8547")).toBe("self-hosted-node");
  });

  it("labels anything else as hosted, and unknown as null", () => {
    expect(deriveRpcProvider("api-nest.n.dwellir.com")).toBe("hosted");
    expect(deriveRpcProvider(KEYED_RPC_URL)).toBe("hosted");
    expect(deriveRpcProvider(undefined)).toBeNull();
    expect(deriveRpcProvider("")).toBeNull();
  });
});

describe("buildWarRoomSnapshot resilience", () => {
  it("produces a complete, honest snapshot when every upstream is down", () => {
    const snapshot = buildWarRoomSnapshot({
      monitor: null,
      stats: null,
      explorerHealth: null,
      apiHealth: null,
      now: 42,
    });

    expect(snapshot.generatedAt).toBe(42);
    expect(snapshot.monitorReachable).toBe(false);
    expect(snapshot.rpc.reachable).toBe(false);
    expect(snapshot.rpc.provider).toBeNull();
    expect(snapshot.indexer.reachable).toBe(false);
    expect(snapshot.indexer.backfillTasks).toEqual([]);
    expect(snapshot.explorer.reachable).toBe(false);
    expect(snapshot.stores.reachable).toBe(false);
    expect(snapshot.api.reachable).toBe(false);
    expect(snapshot.alerts).toEqual([]);
    expect(snapshot.healthStatus).toBeNull();
  });

  it("falls back to /stats for indexer numbers when the monitor is down", () => {
    const snapshot = buildWarRoomSnapshot({
      monitor: null,
      stats: {
        tokens: 10,
        pairs: 5,
        swaps: 100,
        lastProcessedBlock: 900,
        chainHead: 1000,
        chainId: 4663,
        nativeUsd: 3200.5,
      },
      explorerHealth: null,
      apiHealth: { status: "ok", uptime: 123.4 },
      now: 1,
    });

    expect(snapshot.indexer.reachable).toBe(true);
    expect(snapshot.indexer.chainHead).toBe(1000);
    expect(snapshot.indexer.lastProcessedBlock).toBe(900);
    expect(snapshot.indexer.blocksBehind).toBe(100);
    expect(snapshot.api.reachable).toBe(true);
    expect(snapshot.api.uptimeSec).toBe(123.4);
    expect(snapshot.api.swaps).toBe(100);
    expect(snapshot.api.nativeUsd).toBe(3200.5);
    expect(snapshot.chainId).toBe(4663);
  });

  it("uses /explorer/health when present and derives lag defensively", () => {
    const snapshot = buildWarRoomSnapshot({
      monitor: null,
      stats: null,
      explorerHealth: {
        chainId: 4663,
        chainHead: 5000,
        indexedBlock: 4400,
        lag: 600,
        blockCount: 4400,
        transactionCount: 90_000,
        flags: { nft: true, receipts: false, note: "not-a-bool" },
      },
      apiHealth: null,
      now: 1,
    });

    expect(snapshot.explorer.reachable).toBe(true);
    expect(snapshot.explorer.lag).toBe(600);
    expect(snapshot.explorer.blockCount).toBe(4400);
    expect(snapshot.explorer.flags).toEqual({ nft: true, receipts: false });
  });

  it("coerces malformed values instead of crashing or forwarding them", () => {
    const snapshot = buildWarRoomSnapshot({
      monitor: {
        health: { status: "weird", score: 250, alerts: "nope" },
        config: { chainId: "not-a-number", rpcHost: 42 },
        backfill: {
          tasks: [
            { id: 7, label: null, status: "exploded", progressPercent: 250 },
            "garbage",
          ],
        },
        rpc: { byOp: [{ label: "", count: "many" }, null] },
        trafficOps: { pressure: "panic" },
      },
      stats: "not-an-object",
      explorerHealth: [],
      apiHealth: 17,
      now: 1,
    });

    expect(snapshot.healthStatus).toBeNull();
    expect(snapshot.healthScore).toBe(100); // clamped into 0..100
    expect(snapshot.alerts).toEqual([]);
    expect(snapshot.chainId).toBeNull();
    expect(snapshot.rpc.provider).toBeNull();
    expect(snapshot.web.pressure).toBeNull();

    const task = snapshot.indexer.backfillTasks[0];
    expect(snapshot.indexer.backfillTasks).toHaveLength(1);
    expect(task.status).toBe("pending");
    expect(task.progressPercent).toBe(100); // clamped
    expect(task.label).toBe("Backfill");

    expect(snapshot.rpc.byOp).toHaveLength(1);
    expect(snapshot.rpc.byOp[0]).toEqual({ label: "op", count: 0, errors: 0, avgMs: 0 });
  });
});
