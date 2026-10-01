import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  DEX_WATERMARK,
  EXPLORER_WATERMARK,
  failoverRecord,
  makeHarness,
  NODE_HEAD,
  T0,
} from "../test/metricsHarness";
import { INGEST_STALL_MS } from "./ingestOutcome";
import { FALLBACK_CRITICAL_AFTER_MS, NODE_SYNC_TTL_MS, REPLAY_STARVED_MS } from "./MetricsService";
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
