import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  DEX_WATERMARK,
  EXPLORER_WATERMARK,
  failoverRecord,
  makeHarness,
  NODE_HEAD,
  T0,
} from "../test/metricsHarness";
import type { IExplorerRepositories, RetentionFloorsRecord } from "../database/repositories/explorer";
import {
  EXPLORER_HISTORY_TABLES,
  META_EXPLORER_RETENTION_FLOORS,
  parseRetentionFloors,
  serializeRetentionFloors,
  ZERO_TABLE_NUMBERS,
} from "../database/repositories/explorer";
import type { IChainClient, IMetaRepository } from "../interfaces";
import { ExplorerPartitionManager } from "../services/ExplorerPartitionManager";
import { ExplorerPruner } from "../services/ExplorerPruner";
import { TokenListingRefresher, type TokenListingService } from "../services/TokenListingService";
import { NoopLogger } from "../test/kit";
import { INGEST_STALL_MS } from "./ingestOutcome";
import { EXPLORER_PARTITIONS_KEY, parseExplorerPartitionsRecord } from "./metaRecords";
import {
  FALLBACK_CRITICAL_AFTER_MS,
  FLOORS_HELD_EXPLAINED_MS,
  NODE_SYNC_TTL_MS,
  REPLAY_STARVED_MS,
} from "./MetricsService";
import type { MetricsSnapshot, ReplayStatusMetrics } from "./types";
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

/*
 * Time alignment: H is a probe sample (one per NODE_SYNC_TTL_MS) and the
 * fallback head a 5s-cached read, while W is read fresh every build. These
 * drive the real builder at the open dashboard's 3s cadence with heads that
 * MOVE — every fixture above holds the node head constant.
 */
describe("MetricsService chain state — moving heads", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const BASE = 72_000_000;
  const C = 40;

  it("a healthy fleet on a following node reads live on every build — never parked, never catching up", async () => {
    const headAt = (t: number) => BASE + Math.floor((10 * (t - T0)) / 1000); // 10 blk/s
    const h = makeHarness({ dexWatermark: headAt(T0) - C, explorerWatermark: headAt(T0) - C });
    h.node.sync = false;
    let flushed = 26_288_365;
    const seen: string[] = [];
    let parkedOrLag = 0;
    let synced = 0;
    let builds = 0;
    for (let t = T0; t <= T0 + 90_000; t += 1_000) {
      vi.setSystemTime(t);
      h.node.blockNumber = headAt(t);
      h.node.ts = Math.floor(t / 1000) - 1;
      // The DEX tail commits once per 3s poll; the explorer tail commits 1s behind the head.
      const lastPoll = T0 + Math.floor((t - T0) / 3_000) * 3_000;
      h.dexMeta.set("lastProcessedBlock", String(headAt(lastPoll) - C));
      h.exMeta.set("explorerLastBlock", String(headAt(t - 1_000) - C));
      flushed += 10;
      h.exMeta.set("explorer:ingest:blocks_flushed", JSON.stringify({ total: flushed, updatedAt: t }));
      if ((t - T0) % 3_000 !== 0) continue;
      h.metrics.recordBlocksProcessed(30, "live");
      h.exMeta.set("rpc:failover:indexer", failoverRecord("primary", T0 - 60_000));
      h.exMeta.set("rpc:failover:explorer", failoverRecord("primary", T0 - 60_000));
      const s = await h.seam.buildSnapshot();
      builds++;
      const dex = s.chain!.pipelines.dex;
      const ex = s.chain!.pipelines.explorer!;
      seen.push(`${dex.state}/${ex.state}`);
      parkedOrLag += alertsOf(s, "parked").length + alertsOf(s, "behind head").length;
      if (s.indexer.synced === true && s.explorer.synced === true) synced++;
      // The signed distances are as of the build instant: a healthy tail sits c..c+one poll below the node.
      expect(dex.vsNode!).toBeGreaterThanOrEqual(C);
      expect(dex.vsNode!).toBeLessThanOrEqual(C + 30);
      expect(ex.vsNode!).toBeGreaterThanOrEqual(C);
    }
    expect(new Set(seen)).toEqual(new Set(["live/live"]));
    expect(parkedOrLag).toBe(0);
    expect(synced).toBe(builds);
  });

  it("tails at a re-executing node's head read waiting-on-node on every build — the allowance follows the node's rate", async () => {
    const headAt = (t: number) => BASE + Math.floor((45 * (t - T0)) / 1000); // 45 blk/s re-execution
    const sync = (t: number) => ({
      blockNum: headAt(t),
      consensusMaxMessageCount: 76_900_015 + Math.floor((10 * (t - T0)) / 1000),
      executionSyncTarget: 76_900_006 + Math.floor((10 * (t - T0)) / 1000),
      messageOfLastBlock: headAt(t),
    });
    const h = makeHarness({ dexWatermark: headAt(T0) - C, explorerWatermark: headAt(T0) - C });
    const seen: string[] = [];
    for (let t = T0; t <= T0 + 90_000; t += 3_000) {
      vi.setSystemTime(t);
      h.node.sync = sync(t);
      h.node.ts = Math.floor(t / 1000) - 5 * 86_400; // re-executing five-day-old blocks
      h.dexMeta.set("lastProcessedBlock", String(headAt(t - 3_000) - C));
      h.exMeta.set("explorerLastBlock", String(headAt(t - 1_000) - C));
      h.exMeta.set("explorer:ingest:blocks_flushed", JSON.stringify({ total: t, updatedAt: t }));
      h.metrics.recordBlocksProcessed(135, "live");
      h.exMeta.set("rpc:failover:indexer", failoverRecord("primary", T0 - 60_000));
      h.exMeta.set("rpc:failover:explorer", failoverRecord("primary", T0 - 60_000));
      const s = await h.seam.buildSnapshot();
      expect(alertsOf(s, "parked")).toEqual([]);
      // The node's own rate needs two probes; until then the allowance assumes the chain rate.
      if (t >= T0 + NODE_SYNC_TTL_MS) {
        seen.push(`${s.chain!.pipelines.dex.state}/${s.chain!.pipelines.explorer!.state}`);
      }
    }
    expect(new Set(seen)).toEqual(new Set(["waiting-on-node/waiting-on-node"]));
  });

  it("node down, both roles on the fallback: judged against this process's fallback head; a wedged DEX tail pages", async () => {
    const fbHeadAt = (t: number) => BASE + Math.floor((10 * (t - T0)) / 1000);
    const h = makeHarness({ dexWatermark: fbHeadAt(T0) - C, explorerWatermark: fbHeadAt(T0) - C });
    h.node.sync = false;
    h.node.blockNumber = fbHeadAt(T0);
    h.node.ts = Math.floor(T0 / 1000) - 1;
    await h.seam.buildSnapshot();

    // The Nitro container goes down: eth_syncing resolves null and eth_blockNumber throws
    // (HttpChainClient's shapes). Both breakers trip; this indexer process reads the fallback.
    h.node.sync = null;
    h.node.blockNumber = "throw";
    const wedgeAt = T0 + 300_000;
    const states: Record<string, Set<string>> = { before: new Set(), after: new Set() };
    let parked = 0;
    let stoppedCrit = 0;
    let lastDex = h.dexMeta.get("lastProcessedBlock")!;
    for (let t = T0 + 3_000; t <= T0 + 900_000; t += 3_000) {
      vi.setSystemTime(t);
      h.wrapperHead.blockNumber = fbHeadAt(t);
      h.wrapperHead.ts = Math.floor(t / 1000) - 1;
      if ((t - T0) % 15_000 === 0 || t === T0 + 3_000) {
        h.exMeta.set("rpc:failover:indexer", failoverRecord("fallback", T0 + 1_000));
        h.exMeta.set("rpc:failover:explorer", failoverRecord("fallback", T0 + 1_000));
      }
      if (t < wedgeAt) {
        lastDex = String(fbHeadAt(t - 3_000) - C);
        h.metrics.recordBlocksProcessed(30, "live");
      }
      h.dexMeta.set("lastProcessedBlock", lastDex);
      h.exMeta.set("explorerLastBlock", String(fbHeadAt(t - 1_000) - C));
      h.exMeta.set("explorer:ingest:blocks_flushed", JSON.stringify({ total: t, updatedAt: t }));
      const s = await h.seam.buildSnapshot();
      const dex = s.chain!.pipelines.dex;
      if (t > T0 + 20_000 && t < wedgeAt) states.before.add(dex.state);
      if (t > wedgeAt + 240_000) states.after.add(dex.state);
      parked += alertsOf(s, "parked").length;
      if (t > T0 + 20_000) {
        expect(dex.sourceKind).toBe("fallback");
        expect(s.chain!.pipelines.explorer!.state).toBe("live");
      }
      stoppedCrit += alertsOf(s, "DEX ingestion stopped").filter((a) => a.level === "critical").length;
    }
    expect(s0(states.before)).toEqual(["live"]);
    expect(s0(states.after)).toEqual(["stalled"]);
    expect(parked).toBe(0);
    expect(stoppedCrit).toBeGreaterThan(0);
    const last = await h.seam.buildSnapshot();
    expect(alertsOf(last, "DEX ingestion stopped")[0].message).toMatch(/[\d,]+ blocks behind its source/);
    expect(last.indexer.blocksBehind!).toBeGreaterThan(5_000);
  });

  it("09-15 shape on the fallback (eth_syncing false, head five days old): a frozen DEX tail still pages", async () => {
    const frozenHead = 71_000_000;
    const fbHeadAt = (t: number) => BASE + Math.floor((10 * (t - T0)) / 1000);
    const dexWm = fbHeadAt(T0) - 4_510;
    const h = makeHarness({ dexWatermark: dexWm, explorerWatermark: fbHeadAt(T0) - C });
    h.node.sync = false;
    h.node.blockNumber = frozenHead;
    h.node.ts = Math.floor(T0 / 1000) - 5 * 86_400;
    let crit = 0;
    let unknown = 0;
    for (let t = T0; t <= T0 + 450_000; t += 3_000) {
      vi.setSystemTime(t);
      h.wrapperHead.blockNumber = fbHeadAt(t);
      h.wrapperHead.ts = Math.floor(t / 1000) - 1;
      if ((t - T0) % 15_000 === 0) {
        h.exMeta.set("rpc:failover:indexer", failoverRecord("fallback", T0 - 60_000));
        h.exMeta.set("rpc:failover:explorer", failoverRecord("fallback", T0 - 60_000));
      }
      h.exMeta.set("explorerLastBlock", String(fbHeadAt(t - 1_000) - C));
      h.exMeta.set("explorer:ingest:blocks_flushed", JSON.stringify({ total: t, updatedAt: t }));
      const s = await h.seam.buildSnapshot();
      if (s.chain!.pipelines.dex.state === "unknown") unknown++;
      crit += alertsOf(s, "DEX ingestion stopped").filter((a) => a.level === "critical").length;
    }
    const s = await h.seam.buildSnapshot();
    expect(s.chain!.node.state).toBe("frozen");
    expect(s.chain!.node.consensusTip).toBeNull();
    expect(unknown).toBe(0);
    expect(s.chain!.pipelines.dex).toMatchObject({ state: "stalled", sourceKind: "fallback" });
    expect(s.chain!.pipelines.explorer).toMatchObject({ state: "live", sourceKind: "fallback" });
    expect(crit).toBeGreaterThan(0);
  });

  it("a role on the fallback that this process does not read through reads unknown once the tip is stale — never the stale tip", async () => {
    // This explorer-role process stays on the primary; the indexer role tripped to the fallback.
    const h = makeHarness({ role: "explorer", dexWatermark: 72_000_000, explorerWatermark: 71_999_960 });
    h.node.sync = false;
    h.node.blockNumber = 72_000_000;
    h.node.ts = Math.floor(T0 / 1000) - 1;
    h.exMeta.set("rpc:failover:indexer", failoverRecord("fallback", T0 - 60_000));
    const fresh = await h.seam.buildSnapshot();
    // A fresh tip (T := H, eth_syncing false) stands in for the indexer's fallback head.
    expect(fresh.chain!.pipelines.dex).toMatchObject({ sourceKind: "fallback", state: "live" });

    h.node.blockNumber = "throw";
    h.node.sync = null;
    for (let t = T0 + 15_000; t <= T0 + 120_000; t += 15_000) {
      vi.setSystemTime(t);
      h.exMeta.set("rpc:failover:indexer", failoverRecord("fallback", T0 - 60_000));
      h.exMeta.set("rpc:failover:explorer", failoverRecord("primary", T0 - 60_000));
      await h.seam.buildSnapshot();
    }
    const stale = await h.seam.buildSnapshot();
    expect(stale.chain!.node.state).toBe("unreachable");
    expect(stale.chain!.pipelines.dex).toMatchObject({ state: "unknown", sourceHead: null });
    expect(alertsOf(stale, "DEX tail parked")).toEqual([]);
  });
});

function s0(set: Set<string>): string[] {
  return [...set].sort();
}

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

/* -------------------------------------------------------------------------- */
/*  Cross-role records: the explorer gap healer and the listings rebuild       */
/* -------------------------------------------------------------------------- */

describe("MetricsService — healer and listings records", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const MIN = 60_000;
  /** Past the 60 s record cache, so the next build reads the meta row again. */
  const CACHE = 61_000;
  const healerRecord = (over: Record<string, unknown> = {}) =>
    JSON.stringify({
      active: true,
      lastLag: 40,
      range: { from: 71_850_615, to: 76_861_595 },
      healedBlocksTotal: 640,
      updatedAt: Date.now() - 10_000,
      ...over,
    });
  const listingsRecord = (over: Record<string, unknown> = {}) =>
    JSON.stringify({
      lastRunAt: Date.now() - 30_000,
      lastOutcome: "ok",
      lastOkAt: Date.now() - 30_000,
      rows: 129_393,
      consecutiveSkips: 0,
      ...over,
    });

  it("older builds wrote neither record: the explorer ledger keeps the slope-only reading, listings stays null", async () => {
    const h = makeHarness();
    const s = await h.seam.buildSnapshot();
    expect(s.chain!.listings).toBeNull();
    expect(s.chain!.gaps.healer).toBeNull();
    expect(s.chain!.gaps.explorer!.state).toBe("unknown");
    expect(s.chain!.gaps.explorer!.sentence).toContain("older explorer build");
    expect(alertsOf(s, "gap healer")).toEqual([]);
    expect(alertsOf(s, "Token listings")).toEqual([]);
    // The bootstrap builder reads the cached records only — no query of its own.
    const boot = await h.seam.buildBootstrapSnapshot();
    expect(boot.chain!.listings).toBeNull();
  });

  it("draining once the healer's counter is seen to move; held while its gate yields", async () => {
    const h = makeHarness();
    h.exMeta.set("monitor:healer:explorer", healerRecord());
    const first = await h.seam.buildSnapshot();
    expect(first.chain!.gaps.healer).toMatchObject({ active: true, healedBlocksTotal: 640, stale: false });
    // First sight: no movement observed yet, inside the boot grace.
    expect(first.chain!.gaps.explorer!.state).toBe("unknown");

    vi.setSystemTime(T0 + CACHE);
    h.exMeta.set("monitor:healer:explorer", healerRecord({ healedBlocksTotal: 4_480 }));
    const moving = await h.seam.buildSnapshot();
    expect(moving.chain!.gaps.explorer!.state).toBe("draining");
    expect(moving.chain!.gaps.explorer!.numbers).toContain("healer at 71,850,615");

    vi.setSystemTime(T0 + 2 * CACHE);
    h.exMeta.set("monitor:healer:explorer", healerRecord({ active: false, lastLag: 812, healedBlocksTotal: 4_480 }));
    const held = await h.seam.buildSnapshot();
    expect(held.chain!.gaps.explorer).toMatchObject({
      state: "held",
      sentence: "Healing paused — yielding to the explorer live tail (lag 812 > 500).",
    });
  });

  it("idle when the gate is open and the counter has not moved for 10 min", async () => {
    const h = makeHarness();
    h.exMeta.set("monitor:healer:explorer", healerRecord());
    await h.seam.buildSnapshot();
    vi.setSystemTime(T0 + 11 * MIN);
    h.exMeta.set("monitor:healer:explorer", healerRecord()); // re-stamped, counter unchanged
    const s = await h.seam.buildSnapshot();
    expect(s.chain!.gaps.explorer!.state).toBe("idle");
    expect(s.chain!.gaps.explorer!.sentence).toContain("Check the explorer process");
  });

  it("a record older than 90 s at read is stale: the slope-only reading, and no warn before 5 min", async () => {
    const h = makeHarness();
    h.exMeta.set("monitor:healer:explorer", healerRecord({ updatedAt: T0 - 91_000, active: false }));
    const s = await h.seam.buildSnapshot();
    expect(s.chain!.gaps.healer).toMatchObject({ stale: true, ageMs: 91_000 });
    expect(s.chain!.gaps.explorer!.state).toBe("unknown");
    expect(s.chain!.gaps.explorer!.sentence).toContain("has not reported for 1m");
    expect(alertsOf(s, "gap healer")).toEqual([]);

    const fresh = makeHarness();
    fresh.exMeta.set("monitor:healer:explorer", healerRecord({ updatedAt: T0 - 89_000 }));
    expect((await fresh.seam.buildSnapshot()).chain!.gaps.healer!.stale).toBe(false);
  });

  it("warns (-10, explorer) once the record is 5 min old while explorer gaps are owed — never when the ledger is clear", async () => {
    const h = makeHarness();
    h.exMeta.set("monitor:healer:explorer", healerRecord({ updatedAt: T0 - 5 * MIN - 1_000 }));
    const s = await h.seam.buildSnapshot();
    expect(alertsOf(s, "Explorer gap healer not reporting")).toEqual([
      {
        level: "warn",
        component: "explorer",
        message: "Explorer gap healer not reporting — silent for 5m while 5,010,981 explorer blocks are owed",
      },
    ]);

    const clear = makeHarness();
    clear.explorerGapSummary.mockResolvedValue({ ranges: 0, blocks: 0, oldestFrom: null, newestTo: null });
    clear.exMeta.set("monitor:healer:explorer", healerRecord({ updatedAt: T0 - 30 * MIN, range: null }));
    const c = await clear.seam.buildSnapshot();
    expect(c.chain!.gaps.explorer!.state).toBe("clear");
    expect(alertsOf(c, "gap healer")).toEqual([]);
  });

  /*
   * Review finding (both reports): with nothing owed the healer writes nothing
   * and sleeps 60 s, so when a fast-forward records a range the record the
   * reader holds is as old as the last clear write — hours, or days.
   */
  const NONE = { ranges: 0, blocks: 0, oldestFrom: null, newestTo: null };
  const FAST_FORWARD = { ranges: 1, blocks: 20_109, oldestFrom: 76_800_000, newestTo: 76_820_108 };

  const ONSET_AT = T0 + CACHE;
  /** Clear at T0 under an idle record `age` old; the fast-forward is first read at ONSET_AT. */
  async function atOnset(age: number, total: number) {
    const h = makeHarness();
    h.explorerGapSummary.mockResolvedValue(NONE);
    h.exMeta.set("monitor:healer:explorer", healerRecord({ range: null, healedBlocksTotal: total, updatedAt: T0 - age }));
    const before = await h.seam.buildSnapshot();
    expect(before.chain!.gaps.explorer!.state).toBe("clear");
    expect(alertsOf(before, "gap healer")).toEqual([]);
    // The healer is still in its 60 s idle sleep: the record is unchanged.
    h.explorerGapSummary.mockResolvedValue(FAST_FORWARD);
    vi.setSystemTime(ONSET_AT);
    return { h, onset: await h.seam.buildSnapshot() };
  }

  it.each([
    ["3h", 3 * 60 * MIN, 9_000],
    ["3d", 3 * 24 * 60 * MIN, 0],
  ])("a gap onset under a %s-old idle record is neither a warn nor 'has not reported'", async (_label, age, total) => {
    const { h, onset } = await atOnset(age, total);
    expect(onset.chain!.gaps.healer).toMatchObject({ stale: false, silentMs: 0, ageMs: age + CACHE });
    expect(onset.chain!.gaps.explorer).toMatchObject({
      state: "unknown",
      sentence:
        "20,109 blocks owed in 1 ranges — not measurably draining; the explorer gap healer has not picked these ranges up yet.",
    });
    expect(alertsOf(onset, "gap healer")).toEqual([]);

    // The healer's next pass writes the range and its first chunk: draining, still no warn.
    vi.setSystemTime(ONSET_AT + CACHE);
    h.exMeta.set(
      "monitor:healer:explorer",
      healerRecord({ range: { from: 76_800_064, to: 76_820_108 }, healedBlocksTotal: total + 64, updatedAt: ONSET_AT + 20_000 }),
    );
    const picked = await h.seam.buildSnapshot();
    expect(picked.chain!.gaps.explorer!.state).toBe("draining");
    expect(alertsOf(picked, "gap healer")).toEqual([]);
  });

  it("a healer that never picks the onset up is still caught: stale past 90 s of silence, warned past 5 min", async () => {
    const { h } = await atOnset(3 * 60 * MIN, 9_000);
    vi.setSystemTime(ONSET_AT + 2 * CACHE);
    const stale = await h.seam.buildSnapshot();
    expect(stale.chain!.gaps.healer).toMatchObject({ stale: true, silentMs: 2 * CACHE });
    expect(stale.chain!.gaps.explorer!.sentence).toContain("the explorer gap healer has not reported for 2m");
    expect(alertsOf(stale, "gap healer")).toEqual([]);

    vi.setSystemTime(ONSET_AT + 5 * MIN + 1_000);
    const silent = await h.seam.buildSnapshot();
    expect(alertsOf(silent, "Explorer gap healer not reporting")).toEqual([
      {
        level: "warn",
        component: "explorer",
        message: "Explorer gap healer not reporting — silent for 5m while 20,109 explorer blocks are owed",
      },
    ]);
  });

  it("a heal from the previous run is not this run's: no 'idle' at the onset of the next one", async () => {
    const h = makeHarness();
    h.exMeta.set("monitor:healer:explorer", healerRecord());
    await h.seam.buildSnapshot();
    vi.setSystemTime(T0 + CACHE);
    h.exMeta.set("monitor:healer:explorer", healerRecord({ healedBlocksTotal: 4_480 }));
    expect((await h.seam.buildSnapshot()).chain!.gaps.explorer!.state).toBe("draining");
    // The run heals out; the healer's last write names no range.
    vi.setSystemTime(T0 + 2 * CACHE);
    h.explorerGapSummary.mockResolvedValue(NONE);
    h.exMeta.set("monitor:healer:explorer", healerRecord({ range: null, healedBlocksTotal: 4_480 }));
    expect((await h.seam.buildSnapshot()).chain!.gaps.explorer!.state).toBe("clear");

    // Hours later a new run: the healer has picked it up, but its first chunk failed (RPC hiccup).
    const later = T0 + 3 * 60 * MIN;
    vi.setSystemTime(later);
    h.explorerGapSummary.mockResolvedValue(FAST_FORWARD);
    h.exMeta.set(
      "monitor:healer:explorer",
      healerRecord({ range: { from: 76_800_000, to: 76_820_108 }, healedBlocksTotal: 4_480, updatedAt: later - 5_000 }),
    );
    const onset = await h.seam.buildSnapshot();
    expect(onset.chain!.gaps.explorer).toMatchObject({
      state: "unknown",
      sentence: "The explorer gap healer has not healed a chunk since these ranges became owed.",
    });
    expect(alertsOf(onset, "gap healer")).toEqual([]);

    // Ten quiet minutes into this run it is idle, measured from the run's onset.
    vi.setSystemTime(later + 11 * MIN);
    h.exMeta.set(
      "monitor:healer:explorer",
      healerRecord({ range: { from: 76_800_000, to: 76_820_108 }, healedBlocksTotal: 4_480 }),
    );
    const idle = await h.seam.buildSnapshot();
    expect(idle.chain!.gaps.explorer).toMatchObject({
      state: "idle",
      sentence: "Healer is not healing — no chunk in 11m and its lag gate is open. Check the explorer process.",
    });
  });

  it("fills chain.listings from the dex_meta record", async () => {
    const h = makeHarness();
    h.dexMeta.set("listings:last_refresh", listingsRecord());
    const s = await h.seam.buildSnapshot();
    expect(s.chain!.listings).toEqual({
      lastRunAt: T0 - 30_000,
      lastOutcome: "ok",
      lastOkAt: T0 - 30_000,
      rows: 129_393,
      consecutiveSkips: 0,
      nextDueAt: null,
    });
    expect(alertsOf(s, "Token listings")).toEqual([]);
  });

  it("warns (-10, indexer) at 10 skips, or with skips once the last good rebuild is 30 min old", async () => {
    const at = async (over: Record<string, unknown>) => {
      const h = makeHarness();
      h.dexMeta.set("listings:last_refresh", listingsRecord(over));
      return (await h.seam.buildSnapshot()).health;
    };
    const quiet = await at({});
    const ten = await at({ lastOutcome: "skipped-no-rate", consecutiveSkips: 10, lastOkAt: T0 - 5 * MIN });
    expect(ten.alerts.filter((a) => a.message.startsWith("Token listings"))).toEqual([
      {
        level: "warn",
        component: "indexer",
        message: "Token listings rebuild skipped 10× (skipped-no-rate) — screener frozen on rows from 23:06Z",
      },
    ]);
    expect(quiet.score - ten.score).toBe(10);
    const count = async (over: Record<string, unknown>) =>
      (await at(over)).alerts.filter((a) => a.message.startsWith("Token listings")).length;
    expect(await count({ lastOutcome: "refused-empty", consecutiveSkips: 3, lastOkAt: T0 - 31 * MIN })).toBe(1);
    expect(await count({ lastOutcome: "skipped-no-rate", consecutiveSkips: 3, lastOkAt: T0 - 10 * MIN })).toBe(0);
    expect(await count({ lastOutcome: "error", consecutiveSkips: 9, lastOkAt: null })).toBe(0);
    const never = await at({ lastOutcome: "error", consecutiveSkips: 10, lastOkAt: null });
    expect(never.alerts.find((a) => a.message.startsWith("Token listings"))!.message).toContain(
      "no good rebuild on record",
    );
    // A good rebuild clears it however old the previous one was.
    expect(await count({ lastOutcome: "ok", consecutiveSkips: 0, lastOkAt: T0 - 1_000 })).toBe(0);
  });

  it("end to end: a guard-held refresher writes the record the dashboard reads; the task line is never -1", async () => {
    const h = makeHarness();
    const store = {
      get: async (k: string) => h.dexMeta.get(k),
      set: async (k: string, v: string) => void h.dexMeta.set(k, v),
      getNumber: async () => undefined,
      setNumber: async () => {},
    } as unknown as IMetaRepository;
    const service = {
      attachLogger: () => {},
      refreshOutcome: async () => ({ outcome: "skipped-no-rate" as const, rows: null }),
    } as unknown as TokenListingService;
    h.dexMeta.set(
      "listings:last_refresh",
      listingsRecord({ lastOutcome: "skipped-no-rate", consecutiveSkips: 9, lastOkAt: T0 - 40 * MIN }),
    );
    const refresher = new TokenListingRefresher(service, 30_000, new NoopLogger(), h.tracker, store);
    await refresher.runOnce();
    const s = await h.seam.buildSnapshot();
    expect(s.chain!.listings).toMatchObject({ consecutiveSkips: 10, lastOutcome: "skipped-no-rate" });
    expect(alertsOf(s, "Token listings rebuild skipped 10×")).toHaveLength(1);
    const task = s.backfill.tasks.find((t) => t.id === "token-listings")!;
    expect(task.detail).toContain("guard held (no ETH/USD reference)");
    expect(task.detail).toContain("no new trades land while the DEX tail is parked above node");
    expect(task.detail).not.toMatch(/-1\b/);
  });
});

describe("MetricsService — explorer storage (Explorer Plan A PR-3, design §7)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const tableStatus = (over: Record<string, unknown> = {}) => ({
    mode: "partitioned",
    leaves: 11,
    lowestLo: 84_000_000,
    highestHi: 94_000_000,
    runwayBlocks: 3_500_000,
    runwayHours: 97.2,
    retentionFloor: 88_000_000,
    storageFloor: 84_000_000,
    storageFloorAt: null,
    detachPending: null,
    legacy: null,
    bytes: 1,
    violations: [],
    blockedBy: [],
    next: null,
    detached: [],
    staleCheck: null,
    copyback: [],
    ...over,
  });
  const partitionsRecord = (tables: Record<string, Record<string, unknown>> = {}, over: Record<string, unknown> = {}) =>
    JSON.stringify({
      enabled: true,
      width: 1_000_000,
      ahead: 3,
      head: 90_500_000,
      retentionDays: 7,
      pruneEnabled: true,
      floorsAt: Math.floor(Date.now() / 1000) - 60,
      floorsHeld: false,
      floorsRefused: [],
      rosterViolations: [],
      tables: Object.fromEntries(
        ["logs", "token_transfers", "native_transfers", "transactions"].map((t) => [t, tableStatus(tables[t])]),
      ),
      lastPassAt: Date.now() - 60_000,
      lastError: null,
      recentEvents: [],
      updatedAt: Date.now() - 60_000,
      ...over,
    });

  it("no record (an explorer build without the manager): no storage section, no alert", async () => {
    const h = makeHarness();
    const s = await h.seam.buildSnapshot();
    expect(s.explorer.storage ?? null).toBeNull();
    expect(alertsOf(s, "partition")).toEqual([]);
  });

  it("reads the record into explorer.storage, with the dashboard line, in the full and the bootstrap builder", async () => {
    const h = makeHarness();
    h.exMeta.set("monitor:partitions:explorer", partitionsRecord());
    const s = await h.seam.buildSnapshot();
    expect(s.explorer.storage).toMatchObject({ reporting: true, fresh: true, mode: "partitioned", issues: [] });
    expect(s.explorer.storage?.line).toBe("Explorer storage · 4 of 4 tables partitioned · runway 97.2 h");
    const boot = await h.seam.buildBootstrapSnapshot();
    expect(boot.explorer.storage?.line).toBe(s.explorer.storage?.line);
  });

  it("a short runway and a recent missing partition are critical explorer alerts; a short-ish runway warns", async () => {
    const h = makeHarness();
    h.exMeta.set(
      "monitor:partitions:explorer",
      partitionsRecord({ logs: { runwayHours: 10, runwayBlocks: 360_000 }, transactions: { runwayHours: 40, runwayBlocks: 1_400_000 } }),
    );
    h.exMeta.set("explorer:partition_miss_at", JSON.stringify({ at: Date.now() - 60_000, table: "logs", block: 94_000_001 }));
    const s = await h.seam.buildSnapshot();
    expect(alertsOf(s, "Explorer partitions").map((a) => [a.level, a.component])).toEqual([
      ["critical", "explorer"],
      ["critical", "explorer"],
      ["warn", "explorer"],
    ]);
    expect(alertsOf(s, "missing partition")[0].message).toContain("logs block 94,000,001");
  });

  it("amendment A4: a fresh roster record of this fleet without explorer-storage/2 pages while a table is partitioned", async () => {
    const h = makeHarness();
    h.exMeta.set("monitor:partitions:explorer", partitionsRecord());
    h.exMeta.set(
      "monitor:roster:api",
      JSON.stringify({ role: "api", host: "b", box: "b", pid: 1, nodeVersion: "v22", startedAt: 0, jobs: [], updatedAt: Date.now() }),
    );
    const s = await h.seam.buildSnapshot();
    expect(alertsOf(s, "without explorer-storage/2").map((a) => a.level)).toEqual(["critical"]);
  });

  it("the chain-time hold pages unless a critical above already explains it (one cause, one page)", async () => {
    const quiet = makeHarness();
    quiet.exMeta.set("monitor:partitions:explorer", partitionsRecord({}, { floorsHeld: true }));
    const q = await quiet.seam.buildSnapshot();
    const qa = alertsOf(q, "floors held");
    // The 09-30 fixture's node is frozen five days back: the stale-head critical explains the hold.
    expect(q.health.alerts.some((a) => a.level === "critical" && a.component === "rpc")).toBe(true);
    expect(qa.map((a) => a.level)).toEqual(["warn"]);
    expect(qa[0].message).toContain("explained by the critical alert above");

    // A live node and caught-up tails: nothing else explains it, so it pages.
    const live = makeHarness({ dexWatermark: NODE_HEAD - 40, explorerWatermark: NODE_HEAD - 40 });
    live.node.ts = Math.floor(T0 / 1000) - 2;
    live.node.sync = false;
    live.exMeta.set("monitor:partitions:explorer", partitionsRecord({}, { floorsHeld: true }));
    const l = await live.seam.buildSnapshot();
    expect(l.health.alerts.filter((a) => a.level === "critical" && (a.component === "rpc" || a.component === "explorer") && !a.message.includes("floors held"))).toEqual([]);
    expect(alertsOf(l, "floors held").map((a) => a.level)).toEqual(["critical"]);
  });

  it("no pass finished for 15 minutes warns that the manager is not reporting, however recently the record was written", async () => {
    const h = makeHarness();
    h.exMeta.set(
      "monitor:partitions:explorer",
      partitionsRecord({}, { lastPassAt: Date.now() - 16 * 60_000, updatedAt: Date.now() - 60_000 }),
    );
    const s = await h.seam.buildSnapshot();
    expect(alertsOf(s, "partition manager not reporting").map((a) => a.level)).toEqual(["warn"]);
  });

  it("a hold the record still carries after a fast recovery stays explained for 10 minutes, then pages (review dorm-1)", async () => {
    const h = makeHarness({ dexWatermark: NODE_HEAD - 40, explorerWatermark: NODE_HEAD - 40 });
    h.node.sync = false;
    // The node's head is five days old (NODE_HEAD_TS): the stale-head critical explains the hold.
    h.exMeta.set("monitor:partitions:explorer", partitionsRecord({}, { floorsHeld: true }));
    const a = await h.seam.buildSnapshot();
    expect(alertsOf(a, "CHAIN HEAD IS STALE").map((x) => x.level)).toEqual(["critical"]);
    expect(alertsOf(a, "floors held").map((x) => x.level)).toEqual(["warn"]);
    // The node is live again; the manager's record, written before the pruner saw it, still says held.
    const at = async (ms: number) => {
      vi.setSystemTime(ms);
      h.node.ts = Math.floor(ms / 1000) - 2;
      h.exMeta.set("monitor:partitions:explorer", partitionsRecord({}, { floorsHeld: true }));
      return h.seam.buildSnapshot();
    };
    const b = await at(T0 + 3 * 60_000);
    const others = b.health.alerts.filter(
      (x) => x.level === "critical" && (x.component === "rpc" || x.component === "explorer") && !x.message.includes("floors held"),
    );
    expect(others).toEqual([]);
    expect(alertsOf(b, "floors held").map((x) => x.level)).toEqual(["warn"]);
    expect(alertsOf(b, "floors held")[0].message).toContain("(explained by a critical alert that cleared 3m ago)");
    // Still held past FLOORS_HELD_EXPLAINED_MS, with nothing explaining it any more: it pages.
    const c = await at(T0 + FLOORS_HELD_EXPLAINED_MS + 60_000);
    expect(alertsOf(c, "floors held").map((x) => x.level)).toEqual(["critical"]);
  });
});

describe("MetricsService — the floors' chain-time hold across a node stall (reviews dorm-1, ops-2)", () => {
  // The real ExplorerPruner feeds the real ExplorerPartitionManager on today's
  // plain store, and this service reads the manager's record: the whole path a
  // hold takes to a page. The node froze two hours before 14:00Z and recovers
  // at once at 14:10:30, half a manager tick after the record last said held.
  // The explorer then trails the head: 3,000 behind, gaining 900 blocks a
  // step, and it settles 400 behind (inside its band, but above the 150 at
  // which the pruner's sticky lag gate reopens) until 14:45.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const MIN = 60_000;
  const t0 = Date.UTC(2026, 9, 8, 14, 0, 0);
  const B0 = 82_000_000;
  const tB = t0 - 3 * 60 * MIN; // block B0 was sealed at tB; ten blocks a second
  const tip = (ms: number) => B0 + Math.floor((ms - tB) / 100);
  const tsOf = (block: number) => Math.floor(tB / 1000 + (block - B0) / 10);

  function stall(opts: { switchOffAt?: number } = {}) {
    const h = makeHarness();
    const ex = h.exMeta;
    const node = { head: 0 };
    let flushed = 26_000_000;
    const meta = {
      get: async (k: string) => ex.get(k),
      set: async (k: string, v: string) => void ex.set(k, v),
      getNumber: async (k: string) => (ex.has(k) ? Number(ex.get(k)) : undefined),
      setNumber: async (k: string, v: number) => void ex.set(k, String(v)),
    };
    const plain = (table: string, i: number) => ({
      table, oid: 100 + i, relkind: "r", isPartition: false, legacyRange: null, tailExists: false, children: [],
    });
    const session = {
      currentDatabase: async () => "nest",
      readCatalog: async () => ({ tables: Object.fromEntries(EXPLORER_HISTORY_TABLES.map((t, i) => [t, plain(t, i)])), others: [] }),
    };
    const drained = { pruneOlderThanChunk: async () => 0 };
    const repos = {
      meta,
      blocks: {
        maxNumber: async () => Number(ex.get("explorerLastBlock")),
        tsAtOrBelow: async (b: number) => tsOf(b),
        maxNumberBefore: async (cutoff: number) => B0 + (cutoff - Math.floor(tB / 1000)) * 10 - 1,
      },
      logs: drained,
      tokenTransfers: drained,
      nativeTransfers: drained,
      transactions: drained,
      retention: {
        readState: async () => ({ record: parseRetentionFloors(ex.get(META_EXPLORER_RETENTION_FLOORS)), storage: ZERO_TABLE_NUMBERS }),
        writeRecord: async (r: RetentionFloorsRecord) => void ex.set(META_EXPLORER_RETENTION_FLOORS, serializeRetentionFloors(r)),
      },
      partitions: { withMaintenance: async (fn: (s: unknown) => Promise<unknown>) => ({ ran: true, value: await fn(session) }) },
    } as unknown as IExplorerRepositories;
    const client = { getBlockNumber: async () => node.head } as unknown as IChainClient;
    const pruner = new ExplorerPruner(repos, client, 7, 2, 10_000, 30_000, new NoopLogger());
    const seam = pruner as unknown as { running: boolean; prune(): Promise<void> };
    seam.running = true;
    const manager = new ExplorerPartitionManager({
      repos,
      client,
      config: { enabled: true, ahead: 3, tickMs: 300_000, retireWindowUtc: { startHour: 12, endHour: 20 }, consumerHoldHours: 72, retentionDays: 7, txRetentionMultiplier: 2 },
      logger: new NoopLogger(),
      prunerFloorStatus: () => pruner.floorStatus(),
    });
    const frozen = tip(t0 - 120 * MIN);
    const recovery = t0 + 10 * MIN + 30_000;
    const caughtUp = t0 + 45 * MIN;
    let explorer = frozen;
    const levels: string[] = [];
    const run = async (untilMs: number) => {
      for (let ms = t0; ms <= untilMs; ms += 30_000) {
        vi.setSystemTime(ms);
        const live = ms >= recovery;
        node.head = live ? tip(ms) : frozen;
        const trail = ms >= caughtUp ? 40 : 400;
        explorer = !live ? frozen : ms === recovery ? node.head - 3_000 : Math.min(node.head - trail, explorer + 300 + 900);
        h.node.blockNumber = node.head;
        h.node.ts = tsOf(node.head);
        h.node.sync = live
          ? false
          : { blockNum: node.head, consensusMaxMessageCount: tip(ms), executionSyncTarget: tip(ms), messageOfLastBlock: node.head };
        h.dexMeta.set("lastProcessedBlock", String(node.head - 40));
        ex.set("explorerLastBlock", String(explorer));
        flushed += 1_000;
        ex.set("explorer:ingest:blocks_flushed", JSON.stringify({ total: flushed, updatedAt: ms }));
        if (opts.switchOffAt !== undefined && ms >= opts.switchOffAt) ex.set("explorer:prune_enabled", "0");
        await seam.prune();
        if ((ms - t0) % (5 * MIN) === 0) await manager.tick();
        h.metrics.recordBlocksProcessed(300, "live");
        const snap = await h.seam.buildSnapshot();
        levels.push(...alertsOf(snap, "floors held").map((a) => `${(ms - t0) / MIN}:${a.level}`));
      }
      return levels;
    };
    return { run, record: () => parseExplorerPartitionsRecord(ex.get(EXPLORER_PARTITIONS_KEY)) };
  }

  it("the hold is a warn while the frozen head explains it and never pages after the recovery", async () => {
    const w = stall();
    const levels = await w.run(t0 + 60 * MIN);
    expect(levels.filter((l) => l.endsWith(":critical"))).toEqual([]);
    expect(levels.some((l) => l.endsWith(":warn"))).toBe(true);
    expect(w.record()?.floorsHeld).toBe(false);
  });

  it("with the prune switch turned off during the stall, the hold never pages and clears from the record", async () => {
    const w = stall({ switchOffAt: t0 + 5 * MIN });
    const levels = await w.run(t0 + 6 * 60 * MIN);
    expect(levels.filter((l) => l.endsWith(":critical"))).toEqual([]);
    expect(w.record()?.floorsHeld).toBe(false);
  });
});
