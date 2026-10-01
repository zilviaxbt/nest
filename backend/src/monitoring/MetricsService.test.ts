import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { IChainClient, SyncStatus } from "../interfaces";
import type { ExplorerLagGateStatus } from "../indexer/explorerLagGate";
import type { AppConfig } from "../types";
import { NoopLogger } from "../test/kit";
import { BackfillTracker } from "./BackfillTracker";
import { INGEST_STALL_MS } from "./ingestOutcome";
import { Metrics } from "./Metrics";
import {
  FALLBACK_CRITICAL_AFTER_MS,
  MetricsService,
  NODE_SYNC_TTL_MS,
  REPLAY_STARVED_MS,
} from "./MetricsService";
import type { MetricsSnapshot, ReplayStatusMetrics } from "./types";

/*
 * Fixtures are the live numbers read on 2026-09-30 ~23:12Z: the node
 * re-executing at 71.98M with the consensus tip at 76.90M, and both tails
 * parked ~4.9M blocks ABOVE the node after a restart reset their breakers.
 */
const T0 = 1_790_809_917_000; // 2026-09-30T23:11:57Z
const NODE_HEAD = 71_981_746;
const NODE_HEAD_TS = 1_790_314_539; // the node's newest block: 2026-09-25 05:35:39Z
const SYNC_0930: SyncStatus = {
  blockNum: NODE_HEAD,
  consensusMaxMessageCount: 76_900_015,
  executionSyncTarget: 76_900_006,
  messageOfLastBlock: NODE_HEAD,
};
const DEX_WATERMARK = 76_875_262;
const EXPLORER_WATERMARK = 76_884_269;
const KEYED_FALLBACK = "https://rpc.fallback-example.com/sk-live-abc123def456xyz";

type Answer<T> = T | "throw" | "hang";

interface NodeFake {
  sync: Answer<SyncStatus | false | null>;
  blockNumber: Answer<number>;
  /** Unix seconds of whatever block is asked for. */
  ts: number;
}

function answer<T>(a: Answer<T>, what: string): Promise<T> {
  if (a === "hang") return new Promise<T>(() => {});
  if (a === "throw") return Promise.reject(new Error(`${what} failed via ${KEYED_FALLBACK}`));
  return Promise.resolve(a);
}

interface Seam {
  buildSnapshot(): Promise<MetricsSnapshot>;
  buildBootstrapSnapshot(): Promise<MetricsSnapshot>;
}

interface Harness {
  svc: MetricsService;
  seam: Seam;
  node: NodeFake;
  nodeSync: ReturnType<typeof vi.fn>;
  wrapperSync: ReturnType<typeof vi.fn>;
  gapSummary: ReturnType<typeof vi.fn>;
  dexMeta: Map<string, string>;
  exMeta: Map<string, string>;
  metrics: Metrics;
  replay: { current: ReplayStatusMetrics | null };
  explorerGate: { current: ExplorerLagGateStatus | null };
}

function failoverRecord(mode: "primary" | "fallback", since: number, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    mode,
    since,
    failoverCount: mode === "fallback" ? 1 : 0,
    lastFailoverAt: mode === "fallback" ? since : null,
    lastFailoverReason: mode === "fallback" ? `call: read ECONNRESET at ${KEYED_FALLBACK}` : null,
    lastRecoveryAt: null,
    updatedAt: Date.now(),
    ...extra,
  });
}

function makeHarness(opts: { dexWatermark?: number; explorerWatermark?: number } = {}): Harness {
  const node: NodeFake = { sync: SYNC_0930, blockNumber: NODE_HEAD, ts: NODE_HEAD_TS };
  const nodeSync = vi.fn(() => answer(node.sync, "eth_syncing"));
  const nodeProbe = {
    getBlockNumber: vi.fn(() => answer(node.blockNumber, "eth_blockNumber")),
    getBlockTimestamp: vi.fn(() => Promise.resolve(node.ts)),
    getSyncStatus: nodeSync,
  } as unknown as IChainClient;
  // The failover wrapper: it must never be asked for eth_syncing (in fallback
  // mode it would describe the hosted provider as if it were the node).
  const wrapperSync = vi.fn(() => Promise.resolve(false));
  const wrapper = {
    getBlockNumber: vi.fn(() => answer(node.blockNumber, "eth_blockNumber")),
    getBlockTimestamp: vi.fn(() => Promise.resolve(node.ts)),
    getSyncStatus: wrapperSync,
  } as unknown as IChainClient;

  const dexMeta = new Map<string, string>([["lastProcessedBlock", String(opts.dexWatermark ?? DEX_WATERMARK)]]);
  const exMeta = new Map<string, string>([
    ["explorerLastBlock", String(opts.explorerWatermark ?? EXPLORER_WATERMARK)],
    ["explorer:ingest:blocks_flushed", JSON.stringify({ total: 26_288_365, updatedAt: T0 - 26 * 60_000 })],
    ["rpc:failover:indexer", failoverRecord("primary", T0 - 25 * 60_000)],
    ["rpc:failover:explorer", failoverRecord("primary", T0 - 26 * 60_000)],
  ]);
  const metaOf = (m: Map<string, string>) => ({
    get: (k: string) => Promise.resolve(m.get(k)),
    getNumber: (k: string) => Promise.resolve(m.has(k) ? Number(m.get(k)) : undefined),
  });
  const count = { count: () => Promise.resolve(0) };
  const gapSummary = vi.fn((above?: number) =>
    Promise.resolve({
      pending: 1_165,
      parked: 428,
      pendingBlocks: 8_444_395,
      parkedBlocks: 1_703_816,
      oldestPendingFrom: 66_580_843,
      newestPendingTo: DEX_WATERMARK,
      drainableBlocks: above === undefined ? 8_444_395 : 3_550_879,
      blockedBlocks: above === undefined ? 0 : 4_893_516,
    }),
  );
  const repositories = {
    meta: metaOf(dexMeta),
    tokens: count,
    pairs: count,
    swaps: { ...count, swapTimeBounds: () => Promise.resolve(null) },
    launches: count,
    candles: count,
    pairHourly: count,
    tokenListings: { count: () => Promise.resolve(129_393) },
    traderStats: count,
    swapArchive: count,
    ingestGaps: { summary: gapSummary },
  };
  const explorerRepos = {
    meta: metaOf(exMeta),
    blocks: { ...count, latest: () => Promise.resolve([{ ts: Math.floor(T0 / 1000) - 1_600 }]) },
    transactions: { ...count, countMissingReceipts: () => Promise.resolve(0) },
    tokenTransfers: count,
    nativeTransfers: count,
    contractCreations: count,
    relationships: count,
    gaps: {
      summary: () =>
        Promise.resolve({ ranges: 1, blocks: 5_010_981, oldestFrom: 71_850_615, newestTo: 76_861_595 }),
    },
  };
  const config = {
    chainId: 4663,
    rpcUrl: "http://127.0.0.1:8547",
    rpcFallback: { url: KEYED_FALLBACK },
    databasePath: ":memory:",
    port: 4000,
    monitor: { port: 9090 },
    dexDbBackend: "postgres",
    launch: { factories: [] },
    dex: { factories: [], v3Factories: [] },
    indexer: {
      confirmations: 40,
      backfillBlocks: 900_000,
      pollIntervalMs: 3_000,
      logChunkSize: 2_000,
      rpcMaxConcurrency: 44,
      rpcMaxRps: 0,
      swapRetentionHours: 720,
      candleRetentionDays: 90,
      candleFineRetentionDays: 30,
      rpcMonthlyCap: 0,
    },
    explorer: {
      enabled: true,
      coreIndexerEnabled: true,
      maxLagBlocks: 25_000,
      backfillBlocks: 5_000,
      historyBackfillBlocks: 0,
      receiptBackfillEnabled: false,
      receiptBackfillMaxLagBlocks: 0,
      addressBackfillEnabled: false,
      dbBackend: "postgres",
    },
  } as unknown as AppConfig;
  const probe = {
    processMetrics: () => ({
      pid: 1,
      nodeVersion: "v22.23.2",
      uptimeSec: 1_565,
      cpuPercent: 40,
      memory: { rssBytes: 1, heapUsedBytes: 1, heapTotalBytes: 1, externalBytes: 1 },
      eventLoopDelayMs: { mean: 1, max: 5, p99: 10 },
    }),
    systemMetrics: () => ({
      platform: "linux",
      arch: "x64",
      cpuCount: 8,
      cpuModel: "cpu",
      loadAvg1: null,
      totalMemBytes: 1,
      freeMemBytes: 1,
      usedMemPercent: 50,
    }),
    storageMetrics: () => ({
      databasePath: ":memory:",
      databaseBytes: 0,
      components: { mainBytes: 0, walBytes: 0, shmBytes: 0 },
    }),
  };
  const quiet = { snapshot: () => quietOps() };
  const metrics = new Metrics();
  const replay: { current: ReplayStatusMetrics | null } = { current: null };
  const explorerGate: { current: ExplorerLagGateStatus | null } = { current: null };
  const svc = new MetricsService(
    repositories as never,
    wrapper,
    metrics,
    probe as never,
    { getNativeUsd: () => Promise.resolve(2_500) } as never,
    new BackfillTracker(),
    quiet as never,
    { snapshot: () => quietTraffic() } as never,
    { snapshot: () => quietTreasury() } as never,
    { snapshot: () => quietPeaks() } as never,
    config,
    new NoopLogger(),
    explorerRepos as never,
    {
      nodeProbe,
      replayStatus: () => replay.current,
      dexGateStatus: () => ({ suppressed: false, lastLag: 40, at: Date.now() }),
      explorerGateStatus: () => explorerGate.current,
    },
  );
  return {
    svc,
    seam: svc as unknown as Seam,
    node,
    nodeSync,
    wrapperSync,
    gapSummary,
    dexMeta,
    exMeta,
    metrics,
    replay,
    explorerGate,
  };
}

function quietOps() {
  return {
    connected: false,
    lastEventAt: null,
    totals: { attempts: 0, successes: 0, failures: 0, rateLimited: 0, rateLimitedNestApi: 0, rateLimitedUniswap: 0 },
    rates: { attemptsPerMin: 0, successPerMin: 0, failuresPerMin: 0, rateLimitedPerMin: 0 },
    successRatePercent: null,
    byCode: [],
    byStage: [],
    byRoute: [],
    recent: [],
    upstream: null,
  };
}

function quietTraffic() {
  return {
    connected: false,
    lastEventAt: null,
    totals: { requests: 0, errors4xx: 0, errors5xx: 0, rateLimited: 0, blocked: 0, fromWeb: 0, fromNestApi: 0 },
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

function quietTreasury() {
  const asset = (symbol: string) => ({ symbol, balance: 0, balanceRaw: "0", priceUsd: null, valueUsd: null });
  return { enabled: false, address: null, lastRefreshAt: null, lastError: null, native: asset("ETH"), nest: asset("NEST"), totalUsd: null };
}

function quietPeaks() {
  const v = { value: 0, at: 0 };
  return { since: 0, cpuPercent: v, rssBytes: v, hostRamPercent: v, loopP99Ms: v, suggestedVcpu: v, recentSpikes: [] };
}

function alertsOf(s: MetricsSnapshot, needle: string) {
  return s.health.alerts.filter((a) => a.message.includes(needle));
}

describe("MetricsService chain state", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("builds `chain` in BOTH the full and the bootstrap builder (the 09-30 parked state)", async () => {
    const h = makeHarness();
    const boot = await h.seam.buildBootstrapSnapshot();
    expect(boot.chain).toBeDefined();
    expect(boot.chain!.node.state).toBe("catching-up");
    expect(boot.chain!.pipelines.dex.state).toBe("parked-above-node");
    // The cold bootstrap reads no explorer meta: its watermark is not known yet.
    expect(boot.chain!.pipelines.explorer?.state).toBe("unknown");
    // Bootstrap starts no aggregate of its own: no ledger read yet → unknown.
    expect(boot.chain!.gaps.dex.state).toBe("unknown");
    expect(h.gapSummary).not.toHaveBeenCalled();

    const full = await h.seam.buildSnapshot();
    const c = full.chain!;
    expect(c.node).toMatchObject({
      executedHead: NODE_HEAD,
      consensusTip: 76_900_006,
      tipRaw: 76_900_015,
      tipKnown: true,
      syncing: true,
      behindTip: 76_900_006 - NODE_HEAD,
    });
    expect(c.pipelines.dex).toMatchObject({
      state: "parked-above-node",
      vsNode: NODE_HEAD - DEX_WATERMARK,
      vsTip: 76_900_006 - DEX_WATERMARK,
      vsSource: 0,
      resumesAtBlock: DEX_WATERMARK + 1,
    });
    // The ledger is split at the node's executed head.
    expect(h.gapSummary).toHaveBeenCalledWith(NODE_HEAD);
    expect(c.gaps.dex).toMatchObject({ pendingBlocks: 8_444_395, drainableBlocks: 3_550_879, blockedBlocks: 4_893_516 });
    expect(c.gaps.explorer).toMatchObject({ pendingBlocks: 5_010_981, pendingRanges: 1 });
    expect(c.windows.map((w) => w.id)).toEqual(["host-snapshot", "pg-dump"]);
    expect(c.sources.roles.map((r) => `${r.role}:${r.state}`)).toEqual(["indexer:primary", "explorer:primary"]);

    // Legacy fields keep compatible meanings: synced is live-only, blocksBehind is vsSource.
    expect(full.indexer).toMatchObject({ synced: false, blocksBehind: 0, state: "parked-above-node" });
    expect(full.explorer).toMatchObject({ synced: false, blocksBehind: 0, state: "parked-above-node" });

    // Parked is a WARN per tail, never a lag or ingestion-stopped critical;
    // the stale-head critical says the node is re-executing.
    expect(alertsOf(full, "DEX tail parked")).toEqual([
      expect.objectContaining({ level: "warn", component: "indexer" }),
    ]);
    expect(alertsOf(full, "Explorer tail parked")).toEqual([
      expect.objectContaining({ level: "warn", component: "explorer" }),
    ]);
    expect(alertsOf(full, "ingestion stopped")).toEqual([]);
    expect(alertsOf(full, "blocks behind head")).toEqual([]);
    const stale = alertsOf(full, "CHAIN HEAD IS STALE");
    expect(stale).toHaveLength(1);
    expect(stale[0].level).toBe("critical");
    expect(stale[0].message).toContain("re-executing history");
    expect(stale[0].message).toContain("Lag figures below are vs the node");

    // A bootstrap built after a full build reads the cached ledger, no new query.
    const calls = h.gapSummary.mock.calls.length;
    const boot2 = await h.seam.buildBootstrapSnapshot();
    expect(boot2.chain!.gaps.dex.pendingBlocks).toBe(8_444_395);
    expect(h.gapSummary.mock.calls.length).toBe(calls);
  });

  it("asks the PRIMARY node probe for eth_syncing — never the failover wrapper — at most once per TTL", async () => {
    const h = makeHarness();
    await h.seam.buildSnapshot();
    await h.seam.buildSnapshot();
    expect(h.wrapperSync).not.toHaveBeenCalled();
    expect(h.nodeSync).toHaveBeenCalledTimes(1);
    vi.setSystemTime(T0 + NODE_SYNC_TTL_MS + 1);
    await h.seam.buildSnapshot();
    expect(h.nodeSync).toHaveBeenCalledTimes(2);
    expect(h.wrapperSync).not.toHaveBeenCalled();
  });

  it("measures the execution and chain rates from the sample ring and shows an ETA", async () => {
    const h = makeHarness();
    await h.seam.buildSnapshot();
    vi.setSystemTime(T0 + 134_000);
    h.node.sync = {
      blockNum: 71_988_199,
      consensusMaxMessageCount: 76_901_368,
      executionSyncTarget: 76_901_359,
      messageOfLastBlock: 71_988_199,
    };
    const s = await h.seam.buildSnapshot();
    const n = s.chain!.node;
    expect(n.state).toBe("catching-up");
    expect(n.execBlocksPerSec).toBeCloseTo((71_988_199 - NODE_HEAD) / 134, 1);
    expect(n.chainBlocksPerSec).toBeCloseTo((76_901_359 - 76_900_006) / 134, 1);
    expect(n.etaToTipSec).not.toBeNull();
    expect(n.numbers).toContain("ETA");
  });

  it("eth_syncing false: the head comes from eth_blockNumber and the tip is not invented", async () => {
    const h = makeHarness({ dexWatermark: NODE_HEAD - 10, explorerWatermark: NODE_HEAD - 12 });
    h.node.sync = false;
    h.node.ts = Math.floor(T0 / 1000) - 2; // fresh head
    const s = await h.seam.buildSnapshot();
    expect(s.chain!.node).toMatchObject({ state: "following", syncing: false, tipKnown: false, executedHead: NODE_HEAD });
    expect(s.chain!.pipelines.dex.state).toBe("live");
    expect(s.indexer.synced).toBe(true);
  });

  it("a probe that throws keeps the last values, scrubs the error, and reads unreachable after a minute", async () => {
    const h = makeHarness();
    await h.seam.buildSnapshot();
    h.node.sync = "throw";
    h.node.blockNumber = "throw";
    vi.setSystemTime(T0 + NODE_SYNC_TTL_MS + 1);
    const s1 = await h.seam.buildSnapshot();
    expect(s1.chain!.node.state).toBe("catching-up");
    expect(s1.chain!.node.executedHead).toBe(NODE_HEAD);
    expect(s1.chain!.node.consensusTip).toBe(76_900_006);
    expect(s1.chain!.node.probeError).toContain("eth_blockNumber");
    expect(JSON.stringify(s1)).not.toContain("sk-live-abc123def456xyz");
    expect(JSON.stringify(s1)).not.toContain("rpc.fallback-example.com");

    vi.setSystemTime(T0 + NODE_SYNC_TTL_MS + 1 + 61_000);
    const s2 = await h.seam.buildSnapshot();
    expect(s2.chain!.node.state).toBe("unreachable");
    expect(alertsOf(s2, "CHAIN HEAD IS STALE")[0].message).toContain("not answering RPC");
  });

  it("a probe that hangs never holds the build past its budget; last values are served", async () => {
    const h = makeHarness();
    await h.seam.buildSnapshot();
    h.node.sync = "hang";
    h.node.blockNumber = "hang";
    vi.setSystemTime(T0 + NODE_SYNC_TTL_MS + 1);
    const pending = h.seam.buildSnapshot();
    await vi.advanceTimersByTimeAsync(2_500);
    const s = await pending;
    expect(s.chain!.node.state).toBe("catching-up");
    expect(s.chain!.node.executedHead).toBe(NODE_HEAD);
    expect(s.chain!.pipelines.dex.state).toBe("parked-above-node");
  });

  it("DEX ingestion stopped FIRES on a frozen live meter while gap replay keeps the total meter busy", async () => {
    const head = 72_000_000;
    const h = makeHarness({ dexWatermark: head - 12_000, explorerWatermark: head - 20 });
    h.node.sync = false;
    h.node.blockNumber = head;
    h.node.ts = Math.floor(T0 / 1000) - 1;
    h.metrics.recordBlocksProcessed(250, "replay");
    const first = await h.seam.buildSnapshot();
    expect(alertsOf(first, "DEX ingestion stopped")).toEqual([]);

    vi.setSystemTime(T0 + INGEST_STALL_MS + 60_000);
    h.node.ts = Math.floor(Date.now() / 1000) - 1;
    h.metrics.recordBlocksProcessed(250, "replay");
    const s = await h.seam.buildSnapshot();
    expect(s.ingestion.blocksPerMin).toBeGreaterThan(0); // the old meter: replay looked like ingestion
    expect(s.ingestion.replayBlocksPerMin).toBeGreaterThan(0);
    expect(s.ingestion.liveBlocksPerMin).toBe(0);
    expect(s.chain!.pipelines.dex.state).toBe("stalled");
    const crit = alertsOf(s, "DEX ingestion stopped");
    expect(crit).toHaveLength(1);
    expect(crit[0].level).toBe("critical");
    expect(crit[0].message).toContain("12,000 blocks behind its source");
    // Stalled is behind its source, so the lag rule evaluates too (12k: warn band).
    expect(alertsOf(s, "Indexer is 12,000 blocks behind head")[0].level).toBe("warn");
  });

  it("inside an active known window (07:30Z) the critical is annotated and its level never changes", async () => {
    const at0730 = Date.UTC(2026, 9, 1, 7, 30, 0);
    vi.setSystemTime(at0730);
    const head = 72_000_000;
    const h = makeHarness({ dexWatermark: head - 12_000, explorerWatermark: head - 20 });
    h.node.sync = false;
    h.node.blockNumber = head;
    h.node.ts = Math.floor(at0730 / 1000) - 1;
    await h.seam.buildSnapshot();
    vi.setSystemTime(at0730 + INGEST_STALL_MS + 60_000);
    h.node.ts = Math.floor(Date.now() / 1000) - 1;
    const s = await h.seam.buildSnapshot();
    expect(s.chain!.windows.find((w) => w.id === "host-snapshot")?.active).toBe(true);
    const crit = alertsOf(s, "DEX ingestion stopped");
    expect(crit).toHaveLength(1);
    expect(crit[0].level).toBe("critical");
    expect(crit[0].message).toContain("[inside the host-snapshot window 07:00–07:50Z");
    // The headline the notifier fingerprints is untouched by the annotation.
    expect(crit[0].message.split(" — ")[0]).toBe("DEX ingestion stopped");
  });

  it("O6: fallback mode past 15 minutes is CRITICAL; a short stint stays a warn", async () => {
    const h = makeHarness();
    h.exMeta.set("rpc:failover:indexer", failoverRecord("fallback", T0 - 5 * 60_000));
    const short = await h.seam.buildSnapshot();
    expect(alertsOf(short, "RPC FALLBACK MODE")).toEqual([expect.objectContaining({ level: "warn" })]);

    h.exMeta.set("rpc:failover:indexer", failoverRecord("fallback", T0 - FALLBACK_CRITICAL_AFTER_MS - 60_000));
    const long = await h.seam.buildSnapshot();
    const crit = alertsOf(long, "RPC FALLBACK MODE");
    expect(crit).toHaveLength(1);
    expect(crit[0].level).toBe("critical");
    expect(crit[0].message).toContain("16m");
    // The trip reason quoted the keyed URL; nothing in the snapshot may carry it.
    expect(JSON.stringify(long)).not.toContain("sk-live-abc123def456xyz");
  });

  it("O6: the fallback provider failing its own calls is CRITICAL; one stray failure is not", async () => {
    const h = makeHarness();
    h.metrics.recordRpc("fallback:getTransactionInput", false, 20);
    const stray = await h.seam.buildSnapshot();
    expect(alertsOf(stray, "FALLBACK RPC FAILING")).toEqual([]);

    for (let i = 0; i < 6; i++) h.metrics.recordRpc("fallback:getLogs", false, 20);
    h.metrics.recordRpc("fallback:getLogs", true, 20);
    // A failing primary call is not the fallback's failure.
    for (let i = 0; i < 20; i++) h.metrics.recordRpc("getLogs", false, 20);
    const failing = await h.seam.buildSnapshot();
    const crit = alertsOf(failing, "FALLBACK RPC FAILING");
    expect(crit).toHaveLength(1);
    expect(crit[0]).toMatchObject({ level: "critical", component: "rpc" });
  });

  it("names a stood-down explorer gate, a starved replay and an idle replay", async () => {
    const h = makeHarness();
    h.explorerGate.current = { suppressed: false, lag: null, cachedAt: T0, frozen: true };
    h.replay.current = replayStatus({
      startedAt: T0 - 3 * 3_600_000,
      lastChunkAt: T0 - 2 * 3_600_000,
      waitingOn: "dex",
      waitingSince: T0 - REPLAY_STARVED_MS - 60_000,
      dex: "hold",
    });
    const s = await h.seam.buildSnapshot();
    expect(alertsOf(s, "Explorer-lag gate stood down")[0].level).toBe("warn");
    const starved = alertsOf(s, "Gap replay starved");
    expect(starved).toHaveLength(1);
    expect(starved[0].message).toContain("DEX live-lag gate");
    expect(s.chain!.gaps.dex.state).toBe("held");

    h.replay.current = replayStatus({ startedAt: T0 - 3 * 3_600_000, lastChunkAt: T0 - 20 * 60_000 });
    vi.setSystemTime(T0 + 61_000); // the ledger cache expires; a fresh aggregate is read
    const idle = await h.seam.buildSnapshot();
    expect(idle.chain!.gaps.dex.state).toBe("idle");
    expect(alertsOf(idle, "Gap replay idle")[0].level).toBe("warn");
  });

  it("explorer-ingestion and token-listings tasks follow the state, current never above total", async () => {
    const h = makeHarness();
    const s = await h.seam.buildSnapshot();
    const ex = s.backfill.tasks.find((t) => t.id === "explorer-ingestion")!;
    expect(ex.status).toBe("pending");
    expect(ex.detail).toContain("Parked");
    expect(ex.current).toBe(EXPLORER_WATERMARK);
    expect(ex.total!).toBeGreaterThanOrEqual(ex.current!);
    const listings = s.backfill.tasks.find((t) => t.id === "token-listings")!;
    expect(listings.detail).toContain("no new trades land while the DEX tail is parked above node");
    const chainTask = s.backfill.tasks.find((t) => t.id === "chain-ingestion")!;
    expect(chainTask.status).not.toBe("complete");
  });
});

function replayStatus(over: {
  startedAt: number;
  lastChunkAt: number | null;
  waitingOn?: "dex" | "explorer" | null;
  waitingSince?: number | null;
  dex?: "pass" | "hold";
}): ReplayStatusMetrics {
  return {
    startedAt: over.startedAt,
    activeRange: { from: 66_580_843, to: 66_583_000 },
    chunkFrom: 66_580_843,
    chunkSize: 250,
    lastChunkAt: over.lastChunkAt,
    chunksPerMin: 0,
    gate: {
      dex: over.dex ?? "pass",
      dexLag: over.dex === "hold" ? 900 : 40,
      dexYield: 500,
      dexResume: 350,
      explorer: "pass",
      explorerLag: 100,
      explorerYield: 2_000,
      explorerResume: 500,
      waitingOn: over.waitingOn ?? null,
      waitingSince: over.waitingSince ?? null,
      at: T0,
    },
    lastParkAt: null,
    lastParkReason: null,
    backlog: null,
  };
}
