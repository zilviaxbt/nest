import { vi } from "vitest";

import type { IChainClient, SyncStatus } from "../interfaces";
import type { ExplorerLagGateStatus } from "../indexer/explorerLagGate";
import { BackfillTracker } from "../monitoring/BackfillTracker";
import { Metrics } from "../monitoring/Metrics";
import { MetricsService } from "../monitoring/MetricsService";
import type { MetricsSnapshot, ReplayStatusMetrics } from "../monitoring/types";
import type { AppConfig } from "../types";
import { NoopLogger } from "./kit";

/**
 * A MetricsService wired to in-memory fakes of every collaborator, for the
 * snapshot-builder tests and the ops-page smoke test.
 */
/*
 * Fixtures are the live numbers read on 2026-09-30 ~23:12Z: the node
 * re-executing at 71.98M with the consensus tip at 76.90M, and both tails
 * parked ~4.9M blocks ABOVE the node after a restart reset their breakers.
 */
export const T0 = 1_790_809_917_000; // 2026-09-30T23:11:57Z
export const NODE_HEAD = 71_981_746;
export const NODE_HEAD_TS = 1_790_314_539; // the node's newest block: 2026-09-25 05:35:39Z
export const SYNC_0930: SyncStatus = {
  blockNum: NODE_HEAD,
  consensusMaxMessageCount: 76_900_015,
  executionSyncTarget: 76_900_006,
  messageOfLastBlock: NODE_HEAD,
};
export const DEX_WATERMARK = 76_875_262;
export const EXPLORER_WATERMARK = 76_884_269;
export const KEYED_FALLBACK = "https://rpc.fallback-example.com/sk-live-abc123def456xyz";

export type Answer<T> = T | "throw" | "hang";

export interface NodeFake {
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

export interface Seam {
  buildSnapshot(): Promise<MetricsSnapshot>;
  buildBootstrapSnapshot(): Promise<MetricsSnapshot>;
}

export interface Harness {
  svc: MetricsService;
  seam: Seam;
  node: NodeFake;
  /** What the failover wrapper's eth_blockNumber / block timestamp answer; null mirrors the node. */
  wrapperHead: { blockNumber: Answer<number> | null; ts: number | null };
  nodeSync: ReturnType<typeof vi.fn>;
  wrapperSync: ReturnType<typeof vi.fn>;
  gapSummary: ReturnType<typeof vi.fn>;
  explorerGapSummary: ReturnType<typeof vi.fn>;
  tracker: BackfillTracker;
  dexMeta: Map<string, string>;
  exMeta: Map<string, string>;
  metrics: Metrics;
  replay: { current: ReplayStatusMetrics | null };
  explorerGate: { current: ExplorerLagGateStatus | null };
}

export function failoverRecord(mode: "primary" | "fallback", since: number, extra: Record<string, unknown> = {}): string {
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

export function makeHarness(
  opts: { dexWatermark?: number; explorerWatermark?: number; role?: AppConfig["role"] } = {},
): Harness {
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
  const wrapperHead: Harness["wrapperHead"] = { blockNumber: null, ts: null };
  const wrapper = {
    getBlockNumber: vi.fn(() => answer(wrapperHead.blockNumber ?? node.blockNumber, "eth_blockNumber")),
    getBlockTimestamp: vi.fn(() => Promise.resolve(wrapperHead.ts ?? node.ts)),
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
  const explorerGapSummary = vi.fn(() =>
    Promise.resolve<{ ranges: number; blocks: number; oldestFrom: number | null; newestTo: number | null }>({
      ranges: 1,
      blocks: 5_010_981,
      oldestFrom: 71_850_615,
      newestTo: 76_861_595,
    }),
  );
  const explorerRepos = {
    meta: metaOf(exMeta),
    blocks: { ...count, latest: () => Promise.resolve([{ ts: Math.floor(T0 / 1000) - 1_600 }]) },
    transactions: { ...count, countMissingReceipts: () => Promise.resolve(0) },
    tokenTransfers: count,
    nativeTransfers: count,
    contractCreations: count,
    relationships: count,
    gaps: { summary: explorerGapSummary },
  };
  const config = {
    role: opts.role ?? "indexer",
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
  const tracker = new BackfillTracker();
  const svc = new MetricsService(
    repositories as never,
    wrapper,
    metrics,
    probe as never,
    { getNativeUsd: () => Promise.resolve(2_500) } as never,
    tracker,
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
    wrapperHead,
    nodeSync,
    wrapperSync,
    gapSummary,
    explorerGapSummary,
    tracker,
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

