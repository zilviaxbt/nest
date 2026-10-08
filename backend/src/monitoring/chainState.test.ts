import { describe, expect, it } from "vitest";

import {
  CHAIN_SAMPLE_MAX,
  DEFAULT_CHAIN_BLOCKS_PER_SEC,
  HEAD_RATE_MIN_SPAN_MS,
  HEAD_SAMPLE_MAX_AGE_MS,
  NODE_HEAD_STALE_SEC,
  NODE_WORDS,
  PARKED_COMMIT_GRACE_MS,
  PIPELINE_TOLERANCE_POLLS,
  PIPELINE_WORDS,
  appendChainSample,
  deriveExplorerLedgerState,
  deriveGapLedgerState,
  deriveNodeState,
  derivePipelineState,
  deriveSourceState,
  drainRatePerMin,
  etaSec,
  execRate,
  fmtClock,
  fmtDuration,
  fmtSigned,
  fmtUtc,
  latestHeadRate,
  pipelineCompat,
  projectHead,
  replayHold,
  slopePerSec,
  summarizeChain,
  timelineDomain,
  tipRate,
  type ChainSample,
  type ExplorerHealerInput,
  type GapLedgerInput,
  type PipelineStateInput,
  type SourceRoleInput,
} from "./chainState";
import { INGEST_STALL_MS } from "./ingestOutcome";
import { CHAIN_HEAD_STALE_SEC } from "./MetricsService";
import type { PipelineState, ReplayGateMetrics } from "./types";
import {
  CONFIRMATIONS,
  F0915,
  F0925_NOW,
  F0930,
  LEDGER_0930,
  MIN,
  f0925,
  followingNode,
  nodeInput,
  pipelineInput,
} from "../test/chainFixtures";

/* ------------------------------------------------------------------ node --- */

describe("deriveNodeState — incident fixtures", () => {
  it("09-30: re-executing history, with the tip, the gap and an ETA", () => {
    const n = F0930.node;
    expect(n.state).toBe("catching-up");
    expect(n.sentence).toBe("Node is re-executing history after a halt — not yet at the tip.");
    expect(n.numbers).toBe(
      "executed 71,981,746 · tip 76,900,006 · 4,918,260 behind · +45.8 blk/s (chain +10.0) · " +
        "ETA 1d 14h → 2026-10-02 13:21Z",
    );
    expect(n).toMatchObject({
      syncing: true,
      executedHead: 71_981_746,
      consensusTip: 76_900_006,
      tipRaw: 76_900_015,
      tipKnown: true,
      messageOffset: 0,
      behindTip: 4_918_260,
      headAgeSec: 495_378,
    });
    expect(n.netBlocksPerSec).toBeCloseTo(35.8, 9);
    expect(n.etaToTipSec).toBeCloseTo(4_918_260 / 35.8, 3);
  });

  it("09-15: eth_syncing false with a five-day-old unmoving head is a STOPPED node, not a synced one", () => {
    const n = F0915.node;
    expect(n.state).toBe("frozen");
    expect(n.sentence).toBe(
      "Node has stopped: its newest block is 5d 3h old and the executed head has not moved for 10m.",
    );
    expect(n.numbers).toBe("head 70,000,000 · executing 0 blk/s");
    // The node's own head is NOT the tip when its head is stale: no tip is known.
    expect(n).toMatchObject({ syncing: false, tipKnown: false, consensusTip: null, behindTip: null });
    // The wall-clock stale-head rule still has its number.
    expect(n.headAgeSec!).toBeGreaterThan(CHAIN_HEAD_STALE_SEC);
  });

  it("09-25: an eth_syncing object whose blockNum has not moved for 3 minutes is frozen", () => {
    const n = f0925(3 * MIN);
    expect(n.state).toBe("frozen");
    expect(n.sentence).toBe(
      "Node has stopped: its newest block is 5d 5h old and the executed head has not moved for 3m.",
    );
    expect(n.consensusTip).toBe(76_790_000);
    expect(n.behindTip).toBe(76_790_000 - 71_826_526);
  });

  it("09-25 one second short of the frozen window reads as re-executing, but not closing", () => {
    const n = f0925(3 * MIN - 1);
    expect(n.state).toBe("catching-up");
    expect(n.etaToTipSec).toBeNull();
    expect(n.numbers).toBe(
      "executed 71,826,526 · tip 76,790,000 · 4,963,474 behind · not closing on the tip " +
        "(executing 0.0 blk/s, chain advances 10.0 blk/s)",
    );
  });
});

describe("deriveNodeState — precedence and edges", () => {
  const now = F0930.nowMs;
  const stale = now / 1000 - 3_600;

  it("unknown at bootstrap: nothing answered yet", () => {
    const n = deriveNodeState(nodeInput({ nowMs: now, sync: null }));
    expect(n.state).toBe("unknown");
    expect(n.sentence).toBe("Node sync state not sampled yet.");
    expect(n.numbers).toBeNull();
    expect(n.syncing).toBeNull();
  });

  it("stays unknown through a short boot failure, unreachable past 60s", () => {
    const short = deriveNodeState(nodeInput({ nowMs: now, sync: null, failingSince: now - 59_000 }));
    expect(short.state).toBe("unknown");
    const long = deriveNodeState(nodeInput({ nowMs: now, sync: null, failingSince: now - 61_000 }));
    expect(long.state).toBe("unreachable");
    expect(long.sentence).toBe(
      "Node is not answering RPC (for 1m). Roles whose breaker tripped are on the fallback — see Sources.",
    );
    expect(long.numbers).toBeNull();
  });

  it("unreachable reports the last good head and its age, and beats frozen", () => {
    const n = deriveNodeState(
      nodeInput({
        nowMs: now,
        sync: null,
        failingSince: now - 2 * MIN,
        lastGood: { head: 71_981_746, at: now - 2 * MIN },
        headTs: stale,
        headUnchangedMs: 10 * MIN,
      }),
    );
    expect(n.state).toBe("unreachable");
    expect(n.numbers).toBe("last good head 71,981,746, 2m ago");
    expect(n.executedHead).toBe(71_981_746);
    expect(n.consensusTip).toBeNull();
  });

  it("frozen beats catching-up when the head is stale and unmoving", () => {
    const n = deriveNodeState(
      nodeInput({
        nowMs: now,
        sync: { blockNum: 1_000, consensusMaxMessageCount: 9_009, executionSyncTarget: 9_000, messageOfLastBlock: 1_000 },
        blockNumber: 1_000,
        lastGood: { head: 1_000, at: now },
        headTs: stale,
        headUnchangedMs: 4 * MIN,
      }),
    );
    expect(n.state).toBe("frozen");
  });

  it("a moving node that reports synced is following, with its own head as the tip", () => {
    const n = followingNode(76_900_006);
    expect(n.state).toBe("following");
    expect(n.sentence).toBe("Following the chain.");
    expect(n.numbers).toBe("head 76,900,006 · 2s old");
    expect(n).toMatchObject({ consensusTip: 76_900_006, tipKnown: false, behindTip: 0, etaToTipSec: 0 });
  });

  it("needs MORE than 1,000 behind the tip to be catching up", () => {
    const at = (behind: number) =>
      deriveNodeState(
        nodeInput({
          nowMs: now,
          sync: {
            blockNum: 5_000,
            consensusMaxMessageCount: 5_000 + behind + 9,
            executionSyncTarget: 5_000 + behind,
            messageOfLastBlock: 5_000,
          },
          blockNumber: 5_000,
          lastGood: { head: 5_000, at: now },
          headTs: now / 1000 - 1,
          headUnchangedMs: 0,
          execBlocksPerSec: 50,
        }),
      ).state;
    expect(at(1_000)).toBe("following");
    expect(at(1_001)).toBe("catching-up");
  });

  it("applies a non-zero message offset before treating messages as blocks", () => {
    const n = deriveNodeState(
      nodeInput({
        nowMs: now,
        sync: { blockNum: 1_000, consensusMaxMessageCount: 5_012, executionSyncTarget: 5_003, messageOfLastBlock: 1_003 },
        lastGood: { head: 1_000, at: now },
        headTs: now / 1000 - 1,
        headUnchangedMs: 0,
      }),
    );
    expect(n.messageOffset).toBe(3);
    expect(n.consensusTip).toBe(5_000);
    expect(n.behindTip).toBe(4_000);
    expect(n.tipRaw).toBe(5_012);
  });

  it("says the rate is not measured yet before two samples exist, and assumes the chain rate", () => {
    const n = deriveNodeState(
      nodeInput({
        nowMs: now,
        sync: { blockNum: 1_000, consensusMaxMessageCount: 9_009, executionSyncTarget: 9_000, messageOfLastBlock: 1_000 },
        lastGood: { head: 1_000, at: now },
        headTs: stale,
        headUnchangedMs: 0,
      }),
    );
    expect(n.state).toBe("catching-up");
    expect(n.numbers).toBe("executed 1,000 · tip 9,000 · 8,000 behind · execution rate not measured yet");
    expect(n.chainBlocksPerSec).toBe(DEFAULT_CHAIN_BLOCKS_PER_SEC);
    expect(n.netBlocksPerSec).toBeNull();
    expect(n.etaToTipSec).toBeNull();
  });

  it("keeps the stale threshold identical to the wall-clock stale-head alert's", () => {
    expect(NODE_HEAD_STALE_SEC).toBe(CHAIN_HEAD_STALE_SEC);
  });
});

/* ------------------------------------------------------------- pipelines --- */

describe("derivePipelineState — incident fixtures", () => {
  it("09-30 DEX: parked above the node, never 'synced', no lag", () => {
    const p = derivePipelineState(pipelineInput({ node: F0930.node, watermark: F0930.dexWatermark }));
    expect(p.state).toBe("parked-above-node");
    expect(p.sentence).toBe(
      "Parked — watermark is 4,893,516 blocks AHEAD of the node's executed head. " +
        "No new DEX rows until the node executes past 76,875,262 — ETA 1d 5h.",
    );
    expect(p.numbers).toBe("vs tip +24,744");
    expect(p).toMatchObject({
      role: "indexer",
      sourceKind: "node",
      sourceHead: 71_981_746,
      vsNode: -4_893_516,
      vsTip: 24_744,
      vsSource: 0,
      resumesAtBlock: 76_875_263,
    });
    expect(p.resumeEtaSec).toBeCloseTo(4_893_516 / 45.8, 3);
    expect(pipelineCompat(p)).toEqual({ synced: false, blocksBehind: 0 });
  });

  it("09-30 explorer: parked too, with the last commit age", () => {
    const p = derivePipelineState(
      pipelineInput({
        id: "explorer",
        node: F0930.node,
        watermark: F0930.explorerWatermark,
        coreIndexerEnabled: true,
        lastCommitAt: F0930.explorerFlushedAt,
        committedBlocksPerMin: 0,
        commitStalledMs: 26 * MIN,
      }),
    );
    expect(p.state).toBe("parked-above-node");
    expect(p.sentence).toBe(
      "Parked — watermark is 4,902,523 blocks AHEAD of the node's executed head. " +
        "No new explorer rows until the node executes past 76,884,269 — ETA 1d 5h.",
    );
    expect(p.numbers).toBe("vs tip +15,737 · last commit 26m ago");
    expect(p.role).toBe("explorer");
  });

  it("09-30 before the restarts: the parked sentence names the breaker trip that set the watermark", () => {
    const p = derivePipelineState(
      pipelineInput({
        node: F0930.node,
        watermark: F0930.dexWatermark,
        lastFailoverAt: F0930.tripAt,
        lastFailoverReason: F0930.tripReason,
      }),
    );
    expect(p.sentence).toBe(
      "Parked — watermark is 4,893,516 blocks AHEAD of the node's executed head " +
        `(set at 22:15Z while on the fallback: ${F0930.tripReason}). ` +
        "No new DEX rows until the node executes past 76,875,262 — ETA 1d 5h.",
    );
    expect(p.parkedSince).toBe(F0930.tripAt);
    expect(p.parkedReason).toBe(F0930.tripReason);
  });

  it("09-30 with the role still on the fallback: judged against the tip — catching up, stalled, or live", () => {
    const onFallback = (over: Partial<PipelineStateInput>) =>
      derivePipelineState(
        pipelineInput({ node: F0930.node, watermark: F0930.dexWatermark, sourceMode: "fallback", ...over }),
      );
    const catching = onFallback({ committedBlocksPerMin: 250 });
    expect(catching.state).toBe("catching-up");
    expect(catching.sourceKind).toBe("fallback");
    expect(catching.sourceHead).toBe(76_900_006);
    expect(catching.sentence).toBe("Catching up to the fallback — 24,744 behind it, 250 blk/min.");
    expect(pipelineCompat(catching)).toEqual({ synced: false, blocksBehind: 24_744 });

    const stalled = onFallback({ commitStalledMs: 4 * MIN });
    expect(stalled.state).toBe("stalled");
    expect(stalled.sentence).toBe(
      "Stalled — 24,744 blocks are available from its source and nothing has been committed for 4m.",
    );

    const live = onFallback({ watermark: 76_900_006 - 30, committedBlocksPerMin: 600 });
    expect(live.state).toBe("live");
    expect(live.sentence).toBe("Live — 30 blocks behind the tip, 600 blk/min committed.");
    expect(pipelineCompat(live)).toEqual({ synced: true, blocksBehind: 30 });
  });

  it("09-15: both tails at the frozen node's head are waiting on the node — not live, not stalled", () => {
    for (const [id, watermark] of [
      ["dex", F0915.head - 40],
      ["explorer", F0915.head],
    ] as const) {
      const p = derivePipelineState(
        pipelineInput({
          id,
          nowMs: F0915.nowMs,
          node: F0915.node,
          watermark,
          coreIndexerEnabled: true,
          // Counter frozen for days: still nothing to ingest, so never "stalled".
          commitStalledMs: 5 * 86_400_000,
        }),
      );
      expect(p.state, id).toBe("waiting-on-node");
      expect(p.sentence).toBe(
        "Waiting on the node — at its executed head; nothing newer exists to ingest until the node executes it.",
      );
      expect(p.numbers).toBe("tip unknown — the node's newest block is 5d 3h old · the node is not executing");
      expect(p.vsTip).toBeNull();
      expect(pipelineCompat(p).synced).toBe(false);
    }
  });

  it("09-25: both tails at the halted node's head are waiting on the node, with the tip distance", () => {
    const node = f0925(10 * MIN);
    const p = derivePipelineState(
      pipelineInput({ nowMs: F0925_NOW, node, watermark: 71_826_526 - 40, commitStalledMs: 10 * MIN }),
    );
    expect(p.state).toBe("waiting-on-node");
    expect(p.numbers).toBe("4,963,514 behind the tip · the node is not executing");
  });
});

describe("derivePipelineState — precedence table", () => {
  // A node catching up: 4.9M behind the tip, executing 45.8 blk/s.
  const node = F0930.node;
  const H = 71_981_746;
  const state = (over: Partial<PipelineStateInput>): PipelineState =>
    derivePipelineState(pipelineInput({ node, ...over })).state;

  const table: Array<[string, Partial<PipelineStateInput>, PipelineState]> = [
    ["no watermark → unknown", { watermark: null }, "unknown"],
    ["explorer engine off → off", { id: "explorer", watermark: H, coreIndexerEnabled: false }, "off"],
    ["DEX ignores the explorer engine flag", { watermark: H - 10, coreIndexerEnabled: false }, "waiting-on-node"],
    ["parked beats stalled", { watermark: H + 1_000, commitStalledMs: 10 * MIN }, "parked-above-node"],
    ["W = S + c is not parked", { watermark: H + CONFIRMATIONS }, "waiting-on-node"],
    ["W = S + c + 1 is parked", { watermark: H + CONFIRMATIONS + 1 }, "parked-above-node"],
    ["stalled beats catching-up", { watermark: H - 5_000, commitStalledMs: 4 * MIN }, "stalled"],
    ["exactly INGEST_STALL_MS is stalled", { watermark: H - 5_000, commitStalledMs: INGEST_STALL_MS }, "stalled"],
    ["a 2-minute freeze is still catching up", { watermark: H - 5_000, commitStalledMs: 2 * MIN }, "catching-up"],
    ["below the 500-block arm floor a frozen counter is catching up", { watermark: H - 400, commitStalledMs: 10 * MIN }, "catching-up"],
    ["an unknown counter never stalls", { watermark: H - 5_000, commitStalledMs: null }, "catching-up"],
    ["46 behind the source is catching up", { watermark: H - 46 }, "catching-up"],
    ["45 behind the source, node behind the tip → waiting", { watermark: H - 45 }, "waiting-on-node"],
  ];
  it.each(table)("%s", (_label, over, expected) => {
    expect(state(over)).toBe(expected);
  });

  it("stalled is not excused by a node that is itself behind the tip", () => {
    const p = derivePipelineState(pipelineInput({ node, watermark: H - 5_000, commitStalledMs: 4 * MIN }));
    expect(p.state).toBe("stalled");
    expect(p.sentence).toContain("5,000 blocks are available from its source");
  });

  it("catching up to the node names how far the node itself is behind the tip", () => {
    const p = derivePipelineState(
      pipelineInput({ node, watermark: H - 5_000, committedBlocksPerMin: 6_000 }),
    );
    // Closing at 100 blk/s against a source moving at 45.8 blk/s: 5,000 / 54.2 ≈ 92s.
    expect(p.sentence).toBe(
      "Catching up to the node — 5,000 behind it, 6000 blk/min, ETA 1m · the node itself is 4,918,260 behind the tip.",
    );
  });

  it("omits the ETA when the pipeline is not closing on its source", () => {
    const p = derivePipelineState(pipelineInput({ node, watermark: H - 5_000, committedBlocksPerMin: 250 }));
    expect(p.sentence).toBe(
      "Catching up to the node — 5,000 behind it, 250 blk/min · the node itself is 4,918,260 behind the tip.",
    );
  });

  it("is live only when within tolerance of a source that is itself at the tip", () => {
    const tipNode = followingNode(76_900_006);
    const p = derivePipelineState(
      pipelineInput({ node: tipNode, watermark: 76_900_006 - 40, committedBlocksPerMin: 600, lastCommitAt: F0930.nowMs - 3_000 }),
    );
    expect(p.state).toBe("live");
    expect(p.sentence).toBe("Live — 40 blocks behind the tip, 600 blk/min committed.");
    expect(p.numbers).toBe("wm 76,899,966 · vs node +40 · vs tip +40 · 600 blk/min · last commit 3s ago");
    expect(pipelineCompat(p)).toEqual({ synced: true, blocksBehind: 40 });
  });

  it("uses the fallback's own head as the source when the failover record carries it", () => {
    const p = derivePipelineState(
      pipelineInput({ node, watermark: F0930.dexWatermark, sourceMode: "fallback", fallbackHead: 76_880_000 }),
    );
    expect(p.sourceHead).toBe(76_880_000);
    expect(p.vsSource).toBe(76_880_000 - F0930.dexWatermark);
    expect(p.state).toBe("catching-up");
    // vsNode stays measured against the node's executed head.
    expect(p.vsNode).toBe(H - F0930.dexWatermark);
  });

  it("reads a role with no breaker record as primary", () => {
    const p = derivePipelineState(pipelineInput({ node, watermark: F0930.dexWatermark, sourceMode: null }));
    expect(p.sourceKind).toBe("node");
    expect(p.state).toBe("parked-above-node");
  });

  it("is unknown when the node head is not known yet", () => {
    const boot = deriveNodeState(nodeInput({ nowMs: F0930.nowMs, sync: null }));
    const p = derivePipelineState(pipelineInput({ node: boot, watermark: F0930.dexWatermark }));
    expect(p.state).toBe("unknown");
    expect(p.sentence).toBe("Watermark or head not available.");
    expect(pipelineCompat(p)).toEqual({ synced: null, blocksBehind: null });
  });

  it("parked on a stopped node says the node is not executing instead of an ETA", () => {
    const p = derivePipelineState(
      pipelineInput({ nowMs: F0915.nowMs, node: F0915.node, watermark: F0915.head + 5_000 }),
    );
    expect(p.state).toBe("parked-above-node");
    expect(p.sentence).toBe(
      "Parked — watermark is 5,000 blocks AHEAD of the node's executed head. " +
        "No new DEX rows until the node executes past 70,005,000 — the node is not executing.",
    );
    expect(p.resumeEtaSec).toBeNull();
  });
});

/* ------------------------------------------------------- time alignment --- */

describe("latestHeadRate / projectHead", () => {
  const s = (at: number, head: number): ChainSample => ({ at, head, tip: null });

  it("reads the newest probe interval, skips samples closer than the minimum span, and is never negative", () => {
    expect(latestHeadRate([])).toBeNull();
    expect(latestHeadRate([s(0, 1_000)])).toBeNull();
    expect(latestHeadRate([s(0, 1_000), s(HEAD_RATE_MIN_SPAN_MS - 1, 1_100)])).toBeNull();
    expect(latestHeadRate([s(0, 1_000), s(15_000, 1_150)])).toBe(10);
    // The newest sample against the newest one at least the span older, not the oldest.
    expect(latestHeadRate([s(0, 0), s(15_000, 1_000), s(30_000, 1_150), s(32_000, 1_170)])).toBe(10);
    // A node that halted reads 0 one probe later, though its 10-minute slope is still ~10.
    const halted = [s(0, 1_000), s(15_000, 1_150), s(30_000, 1_300), s(45_000, 1_300)];
    expect(latestHeadRate(halted)).toBe(0);
    expect(execRate(halted)).toBeGreaterThan(5);
    expect(latestHeadRate([s(0, 1_000), s(15_000, 990)])).toBe(0);
  });

  it("projects to now at the rate given, and no further than the sample age cap", () => {
    expect(projectHead(1_000, null, 10, 60_000)).toBe(1_000);
    expect(projectHead(1_000, 0, 0, 60_000)).toBe(1_000);
    expect(projectHead(1_000, 0, 10, 15_000)).toBe(1_150);
    expect(projectHead(1_000, 0, 10, 10 * MIN)).toBe(1_000 + 10 * (HEAD_SAMPLE_MAX_AGE_MS / 1000));
    expect(projectHead(1_000, 5_000, 10, 0)).toBe(1_000); // a read "from the future" never subtracts
  });
});

describe("derivePipelineState — references projected to the build instant", () => {
  // A following node sampled 14s ago at 1,000,000, advancing 10 blk/s: its head is ~1,000,140 now.
  const now = F0930.nowMs;
  const H0 = 1_000_000;
  const node = followingNode(H0, now - 14_000);
  const reads = { headAt: now - 14_000, tipAt: now - 14_000, headBlocksPerSec: 10 };
  const POLL = 3_000;
  const ALLOWANCE = Math.ceil((10 * POLL * PIPELINE_TOLERANCE_POLLS) / 1000); // 60
  const aligned = (over: Partial<PipelineStateInput>) =>
    derivePipelineState(pipelineInput({ nowMs: now, node, reads, pollIntervalMs: POLL, ...over }));

  it("a tail c below the true head is live, with signed distances as of now", () => {
    const p = aligned({ watermark: H0 + 140 - CONFIRMATIONS, lastCommitAt: now - 1_000 });
    expect(p.state).toBe("live");
    expect(p).toMatchObject({ sourceHead: H0 + 140, vsNode: CONFIRMATIONS, vsTip: CONFIRMATIONS, vsSource: CONFIRMATIONS });
    // The same fresh watermark against the 14s-old sample, unprojected, reads parked.
    const asRead = derivePipelineState(pipelineInput({ nowMs: now, node, watermark: H0 + 140 - CONFIRMATIONS }));
    expect(asRead.state).toBe("parked-above-node");
  });

  const table: Array<[string, number, number | null, PipelineState]> = [
    ["one poll behind (c + 30) is live", H0 + 140 - CONFIRMATIONS - 30, now - 1_000, "live"],
    ["at the tolerance edge (c + 5 + two polls) is live", H0 + 140 - (CONFIRMATIONS + 5 + ALLOWANCE), now - 1_000, "live"],
    ["one block past it is catching up", H0 + 140 - (CONFIRMATIONS + 6 + ALLOWANCE), now - 1_000, "catching-up"],
    ["above the projected head by c + two polls is not parked", H0 + 140 + CONFIRMATIONS + ALLOWANCE, null, "live"],
    ["one block more is parked", H0 + 140 + CONFIRMATIONS + ALLOWANCE + 1, null, "parked-above-node"],
    ["far above but committed 10s ago is not parked", H0 + 140 + 5_000, now - 10_000, "live"],
    ["far above with the last commit past the grace is parked", H0 + 140 + 5_000, now - PARKED_COMMIT_GRACE_MS - 1, "parked-above-node"],
  ];
  it.each(table)("%s", (_label, watermark, lastCommitAt, expected) => {
    expect(aligned({ watermark, lastCommitAt }).state).toBe(expected);
  });

  it("a head that did not move over the latest interval is not projected (a node that just halted)", () => {
    const p = aligned({ watermark: H0 - CONFIRMATIONS, reads: { ...reads, headBlocksPerSec: 0 } });
    expect(p.sourceHead).toBe(H0);
    expect(p.vsNode).toBe(CONFIRMATIONS);
    // No source advance → no poll allowance: tolerance is c + 5 again.
    expect(aligned({ watermark: H0 - CONFIRMATIONS - 6, reads: { ...reads, headBlocksPerSec: 0 } }).state).toBe(
      "catching-up",
    );
  });

  it("a stopped node is never projected, whatever rate is passed", () => {
    const p = derivePipelineState(
      pipelineInput({
        nowMs: F0915.nowMs,
        node: F0915.node,
        watermark: F0915.head - CONFIRMATIONS,
        reads: { headAt: F0915.nowMs - 14_000, tipAt: null, headBlocksPerSec: 10 },
        pollIntervalMs: POLL,
      }),
    );
    expect(p.sourceHead).toBe(F0915.head);
    expect(p.state).toBe("waiting-on-node");
  });
});

describe("derivePipelineState — a role on the fallback", () => {
  const now = F0930.nowMs;
  const POLL = 3_000;
  const onFallback = (over: Partial<PipelineStateInput> & Pick<PipelineStateInput, "node">) =>
    derivePipelineState(pipelineInput({ nowMs: now, sourceMode: "fallback", pollIntervalMs: POLL, ...over }));

  it("this process's own fallback read is the source, projected at the chain rate from when it was read", () => {
    const p = onFallback({
      node: F0930.node,
      watermark: 76_900_000 - CONFIRMATIONS,
      fallbackHead: 76_900_000 - 50,
      reads: { headAt: now, tipAt: now, headBlocksPerSec: 45.8, fallbackHeadAt: now - 5_000 },
      lastCommitAt: now - 2_000,
    });
    expect(p).toMatchObject({ sourceKind: "fallback", sourceHead: 76_900_000, state: "live" });
  });

  it("a fallback head older than the sample cap gives way to a fresh tip", () => {
    const p = onFallback({
      node: F0930.node,
      watermark: 76_900_006 - CONFIRMATIONS,
      fallbackHead: 76_000_000,
      reads: { headAt: now, tipAt: now, headBlocksPerSec: 45.8, fallbackHeadAt: now - HEAD_SAMPLE_MAX_AGE_MS - 1 },
    });
    expect(p.sourceHead).toBe(76_900_006);
    expect(p.state).toBe("live");
  });

  it("the node unreachable and no fallback read: the stale tip never stands in — the source is unknown", () => {
    const unreachable = deriveNodeState(
      nodeInput({
        nowMs: now,
        sync: {
          blockNum: 71_981_746,
          consensusMaxMessageCount: 76_900_015,
          executionSyncTarget: 76_900_006,
          messageOfLastBlock: 71_981_746,
        },
        failingSince: now - 2 * MIN,
        lastGood: { head: 71_981_746, at: now - 2 * MIN },
        headTs: Date.parse("2026-09-25T05:35:39Z") / 1000,
        headUnchangedMs: 2 * MIN,
      }),
    );
    expect(unreachable.state).toBe("unreachable");
    expect(unreachable.consensusTip).toBe(76_900_006);
    const p = onFallback({
      node: unreachable,
      watermark: 76_900_100,
      reads: { headAt: now - 2 * MIN, tipAt: now - 2 * MIN, headBlocksPerSec: 45.8 },
    });
    expect(p).toMatchObject({ state: "unknown", sourceHead: null, sourceKind: null, vsSource: null });
  });

  it("a tip older than the sample cap does not stand in either, even before the node reads unreachable", () => {
    const p = onFallback({
      node: F0930.node,
      watermark: 76_900_006 - CONFIRMATIONS,
      reads: { headAt: now, tipAt: now - HEAD_SAMPLE_MAX_AGE_MS - 1, headBlocksPerSec: 45.8 },
    });
    expect(p.state).toBe("unknown");
  });

  it("09-15 on the fallback (no tip at all): the fallback read makes a frozen DEX counter stalled, not unknown", () => {
    expect(F0915.node.consensusTip).toBeNull();
    const fb = 70_500_000;
    const p = onFallback({
      nowMs: F0915.nowMs,
      node: F0915.node,
      watermark: fb - 4_510,
      fallbackHead: fb,
      reads: { headAt: F0915.nowMs, tipAt: null, headBlocksPerSec: 0, fallbackHeadAt: F0915.nowMs },
      commitStalledMs: 7 * MIN,
    });
    expect(p).toMatchObject({ state: "stalled", sourceKind: "fallback", vsSource: 4_510 });
    expect(p.sentence).toBe(
      "Stalled — 4,510 blocks are available from its source and nothing has been committed for 7m.",
    );
  });
});

/* ----------------------------------------------------------- gap ledger --- */

describe("deriveExplorerLedgerState", () => {
  const now = F0930.nowMs;
  const EXPLORER_0930 = {
    pendingRanges: 1,
    pendingBlocks: 5_010_981,
    parkedRanges: 0,
    parkedBlocks: 0,
    oldestPendingFrom: 71_850_615,
    newestPendingTo: 76_861_595,
    drainableBlocks: null,
    blockedBlocks: null,
  };

  it("drains on a positive ledger slope, says unknown (never idle or held) without one", () => {
    const draining = deriveExplorerLedgerState({
      nowMs: now,
      summary: EXPLORER_0930,
      summaryAt: now,
      drainBlocksPerMin: 52,
    });
    expect(draining.state).toBe("draining");
    expect(draining.sentence).toBe("5,010,981 blocks owed in 1 ranges. Draining 52 blk/min.");
    const flat = deriveExplorerLedgerState({ nowMs: now, summary: EXPLORER_0930, summaryAt: now, drainBlocksPerMin: 0 });
    expect(flat.state).toBe("unknown");
    expect(flat.sentence).toContain("not measurably draining");
    expect(flat.numbers).toContain("owed 71,850,615 → 76,861,595");
  });

  it("clear and absent ledgers", () => {
    const clear = deriveExplorerLedgerState({
      nowMs: now,
      summary: { ...EXPLORER_0930, pendingRanges: 0, pendingBlocks: 0 },
      summaryAt: now,
      drainBlocksPerMin: null,
    });
    expect(clear.state).toBe("clear");
    const none = deriveExplorerLedgerState({ nowMs: now, summary: null, summaryAt: null, drainBlocksPerMin: null });
    expect(none).toMatchObject({ state: "unknown", sentence: "Gap ledger not available." });
  });

  /* With the healer's record (PR-2): the state follows the healer. */
  const healer = (over: Partial<ExplorerHealerInput> = {}): ExplorerHealerInput => ({
    active: true,
    lastLag: 40,
    range: { from: 71_850_615, to: 76_861_595 },
    fresh: true,
    silentMs: 20_000,
    lastHealAt: now - 60_000,
    seenSince: now - 30 * MIN,
    owedSince: null,
    pauseAt: 500,
    resumeAt: 150,
    ...over,
  });
  const withHealer = (h: ExplorerHealerInput | null, drain: number | null = null) =>
    deriveExplorerLedgerState({ nowMs: now, summary: EXPLORER_0930, summaryAt: now, drainBlocksPerMin: drain, healer: h });

  it("draining while the healer healed a chunk in the last 5 min, with where it is in the numbers", () => {
    const g = withHealer(healer(), 3_000);
    expect(g.state).toBe("draining");
    expect(g.sentence).toBe("5,010,981 blocks owed in 1 ranges. Draining 3000 blk/min.");
    expect(g.numbers).toContain("healer at 71,850,615");
  });

  it("always shows blocks the node cannot serve and blocks the fallback RPC filled", () => {
    const g = withHealer(healer({ unservableBlocks: 2, fallbackHealedBlocks: 7 }), 3_000);
    expect(g.numbers).toContain("healer at 71,850,615");
    expect(g.numbers).toContain("2 blocked (node cannot serve)");
    expect(g.numbers).toContain("7 filled from the fallback RPC");
    // Also once the ledger is clear and the record has gone quiet.
    const clear = deriveExplorerLedgerState({
      nowMs: now,
      summary: { ...EXPLORER_0930, pendingRanges: 0, pendingBlocks: 0 },
      summaryAt: now,
      drainBlocksPerMin: null,
      healer: healer({ range: null, fresh: false, fallbackHealedBlocks: 7 }),
    });
    expect(clear.numbers).toContain("7 filled from the fallback RPC");
    // Nothing added while both are zero or absent (older records).
    expect(withHealer(healer(), 3_000).numbers).not.toContain("fallback");
    expect(withHealer(healer(), 3_000).numbers).not.toContain("blocked");
  });

  it("held while its lag gate yields to the explorer live tail — even with a recent chunk", () => {
    const over = withHealer(healer({ active: false, lastLag: 812 }));
    expect(over.state).toBe("held");
    expect(over.sentence).toBe("Healing paused — yielding to the explorer live tail (lag 812 > 500).");
    // Sticky hysteresis: below the pause line but still above the resume line.
    const sticky = withHealer(healer({ active: false, lastLag: 300 }));
    expect(sticky.sentence).toBe("Healing paused — yielding to the explorer live tail (lag 300, resumes at ≤ 150).");
  });

  it("idle once the gate is open and no chunk landed for 10 min; unknown inside the boot grace", () => {
    const idle = withHealer(healer({ lastHealAt: now - 12 * MIN }));
    expect(idle.state).toBe("idle");
    expect(idle.sentence).toBe(
      "Healer is not healing — no chunk in 12m and its lag gate is open. Check the explorer process.",
    );
    const neverSeen = withHealer(healer({ lastHealAt: null, seenSince: now - 11 * MIN }));
    expect(neverSeen.state).toBe("idle");
    const booting = withHealer(healer({ lastHealAt: null, seenSince: now - 2 * MIN }));
    expect(booting.state).toBe("unknown");
    expect(booting.sentence).toContain("has not healed a chunk since this process began reading its record");
  });

  it("clear whatever the healer says when nothing is owed", () => {
    const g = deriveExplorerLedgerState({
      nowMs: now,
      summary: { ...EXPLORER_0930, pendingRanges: 0, pendingBlocks: 0 },
      summaryAt: now,
      drainBlocksPerMin: null,
      healer: healer({ active: false, range: null }),
    });
    expect(g).toMatchObject({ state: "clear", sentence: "No history owed." });
  });

  it("a stale record falls back to the slope reading and says how long the healer has been silent", () => {
    const stale = withHealer(healer({ fresh: false, silentMs: 7 * MIN, active: false }));
    expect(stale.state).toBe("unknown");
    expect(stale.sentence).toContain("the explorer gap healer has not reported for 7m");
    expect(withHealer(healer({ fresh: false, silentMs: 7 * MIN }), 52).state).toBe("draining");
    // No record at all: an explorer build from before it.
    expect(withHealer(null).sentence).toContain("no state record from the explorer gap healer (older explorer build)");
  });

  /*
   * Onset of a run (review finding): the healer writes nothing while nothing
   * is owed, so the record the reader holds when ranges appear is the one it
   * wrote as the ledger went clear, hours ago, with its previous run's gate
   * and last heal.
   */
  it("a fresh record that names no range predates the owed ranges: slope reading, 'not picked up yet'", () => {
    const onset = withHealer(
      healer({ range: null, active: false, lastLag: 812, lastHealAt: now - 3 * 60 * MIN, owedSince: now - 30_000 }),
    );
    expect(onset.state).toBe("unknown");
    expect(onset.sentence).toBe(
      "5,010,981 blocks owed in 1 ranges — not measurably draining; the explorer gap healer has not picked these ranges up yet.",
    );
    // Its old gate is not this run's: never "held" (or "idle") on it.
    expect(onset.sentence).not.toContain("paused");
    expect(withHealer(healer({ range: null, owedSince: now - 30_000 }), 52).state).toBe("draining");
  });

  it("the idle clock starts at the run's first sighting, not at a heal from the previous run", () => {
    // The healer has picked the range up but healed nothing yet (an RPC hiccup at onset).
    const early = withHealer(healer({ lastHealAt: null, owedSince: now - 2 * MIN }));
    expect(early.state).toBe("unknown");
    expect(early.sentence).toBe("The explorer gap healer has not healed a chunk since these ranges became owed.");
    const late = withHealer(healer({ lastHealAt: null, owedSince: now - 11 * MIN }));
    expect(late.state).toBe("idle");
    expect(late.sentence).toBe("Healer is not healing — no chunk in 11m and its lag gate is open. Check the explorer process.");
    // A process that booted into an owed run keeps the boot-grace wording.
    const boot = withHealer(healer({ lastHealAt: null, seenSince: now - 2 * MIN, owedSince: now - 2 * MIN }));
    expect(boot.sentence).toContain("since this process began reading its record");
  });
});

describe("state words", () => {
  it("names every pipeline and node state, as the map and the dashboard print them", () => {
    expect(PIPELINE_WORDS).toEqual({
      live: "live",
      "waiting-on-node": "waiting on node",
      "catching-up": "catching up",
      "parked-above-node": "parked above node",
      stalled: "stalled",
      off: "off",
      unknown: "unknown",
    });
    expect(NODE_WORDS["catching-up"]).toBe("re-executing");
    expect(NODE_WORDS.following).toBe("following");
  });
});

describe("deriveGapLedgerState", () => {
  const now = F0930.nowMs;
  const ledger = (over: Partial<GapLedgerInput>) =>
    deriveGapLedgerState({
      nowMs: now,
      summary: LEDGER_0930,
      summaryAt: now,
      drainBlocksPerMin: null,
      replayBlocksPerMin: 0,
      lastChunkAt: null,
      replayStartedAt: now - 30 * MIN,
      hold: null,
      ...over,
    });
  const dexHold = (lag: number, since: number | null = now - 3 * MIN) => ({
    by: "dex" as const,
    lag,
    yieldAt: 500,
    resumeAt: 350,
    since,
  });

  it("09-30: draining, with what is reachable now and what waits for the node", () => {
    const g = ledger({ replayBlocksPerMin: 250, lastChunkAt: now - 20_000 });
    expect(g.state).toBe("draining");
    expect(g.sentence).toBe(
      "8,445,145 blocks owed in 1,165 ranges. Draining 250 blk/min — 3,551,629 reachable now (≈ 9d 20h), " +
        "4,893,516 wait for the node. 428 ranges · 1,703,816 blocks parked.",
    );
    expect(g.numbers).toBe(
      "owed 66,580,093 → 76,875,262 · 8,445,145 blocks in 1,165 ranges · 3,551,629 reachable · " +
        "4,893,516 above the node · 428 ranges · 1,703,816 blocks parked",
    );
    expect(g.drainBlocksPerMin).toBe(250);
    expect(g.etaSec).toBeCloseTo((3_551_629 / 250) * 60, 3);
  });

  it("prefers the ledger's own slope over the replay meter when it is measurably draining", () => {
    expect(ledger({ replayBlocksPerMin: 250, drainBlocksPerMin: 300 }).drainBlocksPerMin).toBe(300);
    // A slope pushed negative by newly minted gaps falls back to the meter.
    expect(ledger({ replayBlocksPerMin: 250, drainBlocksPerMin: -9_000 }).drainBlocksPerMin).toBe(250);
  });

  it("is unknown without a summary", () => {
    const g = ledger({ summary: null });
    expect(g.state).toBe("unknown");
    expect(g.sentence).toBe("Gap ledger not available.");
  });

  it("is clear when nothing is pending, carrying the parked note in its numbers", () => {
    const g = ledger({
      summary: { ...LEDGER_0930, pendingRanges: 0, pendingBlocks: 0, drainableBlocks: 0, blockedBlocks: 0 },
    });
    expect(g.state).toBe("clear");
    expect(g.sentence).toBe("No history owed.");
    expect(g.numbers).toBe("428 ranges · 1,703,816 blocks parked");
  });

  it("is held when replay is idle and a gate holds it — naming the gate, the lag and since when", () => {
    const g = ledger({ lastChunkAt: now - 2 * MIN, hold: dexHold(900) });
    expect(g.state).toBe("held");
    expect(g.sentence).toBe("Replay paused — yielding to the DEX live tail (lag 900 > 500) since 23:08Z.");
  });

  it("does not claim lag > yield while the sticky gate holds inside its hysteresis band", () => {
    const g = ledger({ hold: dexHold(400) });
    expect(g.sentence).toBe("Replay paused — yielding to the DEX live tail (lag 400, resumes at ≤ 350) since 23:08Z.");
  });

  it("names the explorer when the cross-pipeline gate holds", () => {
    const g = ledger({
      hold: { by: "explorer", lag: 5_124, yieldAt: 2_000, resumeAt: 500, since: null },
    });
    expect(g.sentence).toBe("Replay paused — yielding to the explorer (lag 5,124 > 2,000).");
  });

  it("a moving replay meter is draining even while a gate reports a hold", () => {
    expect(ledger({ replayBlocksPerMin: 250, hold: dexHold(900) }).state).toBe("draining");
  });

  it("is blocked-by-node when everything owed lies above the node's head (beats idle)", () => {
    const g = ledger({
      summary: { ...LEDGER_0930, drainableBlocks: 0, blockedBlocks: LEDGER_0930.pendingBlocks },
      lastChunkAt: now - 30 * MIN,
    });
    expect(g.state).toBe("blocked-by-node");
    expect(g.sentence).toBe(
      "All owed blocks lie above what the node has executed; the drain resumes as the node executes them.",
    );
  });

  it("is idle after 10 quiet minutes with nothing holding it", () => {
    const g = ledger({ lastChunkAt: now - 11 * MIN });
    expect(g.state).toBe("idle");
    expect(g.sentence).toBe(
      "Replay is not running — no chunk in 11m and nothing is holding it. Check the indexer process.",
    );
  });

  it("measures idle from the replayer's start when no chunk ever landed", () => {
    const g = ledger({ lastChunkAt: null, replayStartedAt: now - 12 * MIN });
    expect(g.state).toBe("idle");
    expect(g.sentence).toContain("no chunk in 12m");
  });

  it("keeps draining between 5 and 10 quiet minutes (not yet idle)", () => {
    expect(ledger({ lastChunkAt: now - 7 * MIN }).state).toBe("draining");
  });

  it("is unknown in the boot window before the first chunk", () => {
    const g = ledger({ lastChunkAt: null, replayStartedAt: now - MIN });
    expect(g.state).toBe("unknown");
    expect(g.sentence).toBe("Replay has not committed a chunk since this process started.");
  });

  it("handles a ledger that cannot split at the node head (the explorer's healer range)", () => {
    const explorerLedger = {
      pendingRanges: 1,
      pendingBlocks: 5_009_189,
      parkedRanges: 0,
      parkedBlocks: 0,
      oldestPendingFrom: 71_852_407,
      newestPendingTo: 76_861_595,
      drainableBlocks: null,
      blockedBlocks: null,
    };
    const g = ledger({ summary: explorerLedger, drainBlocksPerMin: 52, replayBlocksPerMin: null, lastChunkAt: now - MIN });
    expect(g.state).toBe("draining");
    expect(g.sentence).toBe("5,009,189 blocks owed in 1 ranges. Draining 52 blk/min.");
    // With no split, the whole debt is what the rate must cover.
    expect(g.etaSec).toBeCloseTo((5_009_189 / 52) * 60, 3);
    // Never blocked-by-node without a split to prove it.
    expect(ledger({ summary: explorerLedger, lastChunkAt: now - 30 * MIN }).state).toBe("idle");
  });
});

describe("replayHold", () => {
  const gate = (over: Partial<ReplayGateMetrics>): ReplayGateMetrics => ({
    dex: "pass",
    dexLag: 120,
    dexYield: 500,
    dexResume: 350,
    explorer: "pass",
    explorerLag: 300,
    explorerYield: 2_000,
    explorerResume: 500,
    waitingOn: null,
    waitingSince: null,
    at: 1,
    ...over,
  });

  it("is null when both gates pass or nothing is known", () => {
    expect(replayHold(gate({}))).toBeNull();
    expect(replayHold(null)).toBeNull();
    expect(replayHold(gate({ explorer: "stood-down" }))).toBeNull();
  });

  it("prefers the gate the replayer is sitting in, with since", () => {
    expect(
      replayHold(gate({ dex: "hold", explorer: "hold", explorerLag: 5_124, waitingOn: "explorer", waitingSince: 77 })),
    ).toEqual({ by: "explorer", lag: 5_124, yieldAt: 2_000, resumeAt: 500, since: 77 });
    expect(replayHold(gate({ dex: "hold", dexLag: 900, waitingOn: "dex", waitingSince: 88 }))).toEqual({
      by: "dex",
      lag: 900,
      yieldAt: 500,
      resumeAt: 350,
      since: 88,
    });
  });

  it("reports a sticky hold the replayer is not inside yet, without a since", () => {
    expect(replayHold(gate({ dex: "hold", dexLag: 900 }))).toMatchObject({ by: "dex", since: null });
  });
});

/* -------------------------------------------------------------- sources --- */

describe("deriveSourceState", () => {
  const now = F0930.nowMs;
  const src = (over: Partial<SourceRoleInput>) =>
    deriveSourceState({
      nowMs: now,
      role: "indexer",
      mode: "primary",
      since: now - 25 * MIN,
      updatedAt: now - 5_000,
      stale: false,
      lastFailoverReason: null,
      primaryKind: "self-hosted-node",
      nodeState: "catching-up",
      nodeBehindTip: 4_918_260,
      ...over,
    });

  it("primary", () => {
    const s = src({ nodeState: "following" });
    expect(s.state).toBe("primary");
    expect(s.text).toBe("indexer — node (primary)");
  });

  it("fallback, with when and why, and the primary's lag once the record carries heads", () => {
    const s = src({ role: "explorer", mode: "fallback", since: F0930.tripAt, lastFailoverReason: "getBlockNumber: read ECONNRESET" });
    expect(s.state).toBe("fallback");
    expect(s.text).toBe("explorer — public RPC (fallback since 22:15Z: getBlockNumber: read ECONNRESET)");
    const withLag = src({ mode: "fallback", since: F0930.tripAt, headLagBlocks: 5_050_782 });
    expect(withLag.text).toBe("indexer — public RPC (fallback since 22:15Z) · primary lagging 5,050,782");
  });

  it("reset-by-restart: primary again, a wiped trip, and the node still behind", () => {
    const s = src({
      priorFallback: {
        since: F0930.tripAt,
        reason: "call: read ECONNRESET",
        resetAt: Date.parse("2026-09-30T22:46:09Z"),
      },
    });
    expect(s.state).toBe("reset-by-restart");
    expect(s.text).toBe(
      "indexer — node (primary). Breaker RESET BY RESTART 22:46Z; it was on the fallback since 22:15Z " +
        "(call: read ECONNRESET) and the node is still 4,918,260 behind.",
    );
  });

  it("is plain primary again once the node follows the chain", () => {
    const s = src({
      nodeState: "following",
      priorFallback: { since: F0930.tripAt, reason: null, resetAt: now - MIN },
    });
    expect(s.state).toBe("primary");
  });

  it("stale beats every mode (its record cannot be trusted)", () => {
    const s = src({ role: "api", mode: "fallback", stale: true, updatedAt: now - 3 * MIN });
    expect(s.state).toBe("stale");
    expect(s.text).toBe("api — not reporting (last 3m ago)");
    expect(src({ stale: true, updatedAt: null }).text).toBe("indexer — not reporting (never reported)");
  });

  it("labels a hosted primary and an unknown kind without inventing a node", () => {
    expect(src({ primaryKind: "hosted", nodeState: "following" }).text).toBe("indexer — hosted RPC (primary)");
    expect(src({ primaryKind: null, nodeState: "following" }).text).toBe("indexer — primary endpoint (primary)");
  });
});

/* ------------------------------------------------------------- timeline --- */

describe("timelineDomain", () => {
  it("09-30: spans oldest owed to the tip, padded 1% each side", () => {
    expect(
      timelineDomain({
        tip: 76_900_006,
        marks: [71_981_746, 76_875_262, 76_884_269],
        oldestPendingFrom: 66_580_093,
      }),
    ).toEqual({ lo: 66_476_893, hi: 77_003_206 });
  });

  it("a caught-up fleet gets the 100k minimum span centred on the tip", () => {
    expect(timelineDomain({ tip: 76_900_006, marks: [76_899_990, 76_899_970, 76_900_000] })).toEqual({
      lo: 76_850_006,
      hi: 76_950_006,
    });
  });

  it("widens symmetrically around the tip far enough to keep every mark on scale", () => {
    expect(timelineDomain({ tip: 1_000_000, marks: [940_000] })).toEqual({ lo: 940_000, hi: 1_060_000 });
  });

  it("never goes below block 0 and is null with nothing to draw", () => {
    expect(timelineDomain({ tip: 10, marks: [0] })).toEqual({ lo: 0, hi: 50_010 });
    expect(timelineDomain({ tip: null, marks: [null] })).toBeNull();
  });
});

/* -------------------------------------------------------- rates & slopes --- */

describe("rates, slopes and ETA", () => {
  it("least-squares slope recovers a linear rate", () => {
    const pts = Array.from({ length: 10 }, (_, k) => [k * 15_000, 71_981_746 + k * 687] as const);
    expect(slopePerSec(pts)).toBeCloseTo(45.8, 9);
  });

  it("needs two samples at least 15s apart", () => {
    expect(slopePerSec([[0, 1]])).toBeNull();
    expect(slopePerSec([[0, 1], [14_999, 100]])).toBeNull();
    expect(slopePerSec([[0, 1], [15_000, 151]])).toBeCloseTo(10, 9);
  });

  it("keeps the ring to 40 samples and 10 minutes, oldest first", () => {
    let ring: ChainSample[] = [];
    for (let k = 0; k < 60; k++) ring = appendChainSample(ring, { at: k * 15_000, head: k, tip: k + 1 });
    expect(ring).toHaveLength(CHAIN_SAMPLE_MAX);
    expect(ring[0].at).toBe(20 * 15_000);
    ring = appendChainSample(ring, { at: 59 * 15_000 + 11 * MIN, head: 99, tip: null });
    expect(ring).toHaveLength(1);
    // A sample older than the newest one drops everything after it.
    const r2 = appendChainSample([{ at: 100, head: 1, tip: 1 }, { at: 200, head: 2, tip: 2 }], { at: 150, head: 9, tip: 9 });
    expect(r2.map((s) => s.at)).toEqual([100, 150]);
  });

  it("derives exec and tip rates from the ring, skipping samples without a tip", () => {
    const ring: ChainSample[] = [
      { at: 0, head: 1_000, tip: 5_000 },
      { at: 15_000, head: 1_687, tip: null },
      { at: 30_000, head: 2_374, tip: 5_300 },
    ];
    expect(execRate(ring)).toBeCloseTo(45.8, 9);
    expect(tipRate(ring)).toBeCloseTo(10, 9);
  });

  it("drain rate is the shrinking slope of pending blocks over the last hour", () => {
    const now = 120 * MIN;
    const pts = Array.from({ length: 121 }, (_, k) => [k * MIN, 9_000_000 - k * 270] as const);
    expect(drainRatePerMin(pts, now)).toBeCloseTo(270, 6);
    // A freshly minted gap inside the window reads as negative drain.
    const minted = [...pts.slice(0, 120), [120 * MIN, 9_000_000 + 5_000_000] as const];
    expect(drainRatePerMin(minted, now)!).toBeLessThan(0);
    expect(drainRatePerMin([], now)).toBeNull();
  });

  it("ETA is zero when nothing remains and null when not closing", () => {
    expect(etaSec(0, 10)).toBe(0);
    expect(etaSec(-5, null)).toBe(0);
    expect(etaSec(100, 0)).toBeNull();
    expect(etaSec(100, -1)).toBeNull();
    expect(etaSec(100, null)).toBeNull();
    expect(etaSec(100, 4)).toBe(25);
  });
});

describe("formatting", () => {
  it("formats durations, signed deltas and UTC stamps", () => {
    expect(fmtDuration(495_378)).toBe("5d 17h");
    expect(fmtDuration(4 * 3_600 + 12 * 60)).toBe("4h 12m");
    expect(fmtDuration(7 * 60 + 59)).toBe("7m");
    expect(fmtDuration(45.9)).toBe("45s");
    expect(fmtDuration(-3)).toBe("0s");
    expect(fmtSigned(24_744)).toBe("+24,744");
    expect(fmtSigned(-4_893_516)).toBe("-4,893,516");
    expect(fmtSigned(0.2)).toBe("0");
    expect(fmtUtc(Date.parse("2026-10-02T13:21:38Z"))).toBe("2026-10-02 13:21Z");
    const now = Date.parse("2026-09-30T23:11:57Z");
    expect(fmtClock(Date.parse("2026-09-30T22:15:57Z"), now)).toBe("22:15Z");
    expect(fmtClock(Date.parse("2026-09-25T05:35:39Z"), now)).toBe("2026-09-25 05:35Z");
  });
});

/* -------------------------------------------------------------- summary --- */

describe("summarizeChain", () => {
  const now = F0930.nowMs;
  const primary = deriveSourceState({
    nowMs: now,
    role: "indexer",
    mode: "primary",
    since: now,
    updatedAt: now,
    stale: false,
    lastFailoverReason: null,
    primaryKind: "self-hosted-node",
    nodeState: "following",
    nodeBehindTip: 0,
  });

  it("09-30: worst is warn and the headline is the node (first at that tone)", () => {
    const dex = derivePipelineState(pipelineInput({ node: F0930.node, watermark: F0930.dexWatermark }));
    const s = summarizeChain({ node: F0930.node, pipelines: [dex, null], gaps: [null], sources: [primary] });
    expect(s).toEqual({ worst: "warn", headline: F0930.node.sentence });
  });

  it("09-15: a stopped node is bad", () => {
    expect(summarizeChain({ node: F0915.node, pipelines: [], gaps: [], sources: [] })).toEqual({
      worst: "bad",
      headline: F0915.node.sentence,
    });
  });

  it("a stalled pipeline under a healthy node is the headline", () => {
    const node = followingNode(76_900_006);
    const stalled = derivePipelineState(
      pipelineInput({ node, watermark: 76_890_000, commitStalledMs: 5 * MIN }),
    );
    const s = summarizeChain({ node, pipelines: [stalled], gaps: [], sources: [primary] });
    expect(s.worst).toBe("bad");
    expect(s.headline).toBe(stalled.sentence);
  });

  it("an all-good fleet reads good, and a bootstrap one reads info", () => {
    const node = followingNode(76_900_006);
    const live = derivePipelineState(pipelineInput({ node, watermark: 76_900_000 }));
    expect(summarizeChain({ node, pipelines: [live], gaps: [], sources: [primary] })).toEqual({
      worst: "good",
      headline: "Following the chain.",
    });
    const boot = deriveNodeState(nodeInput({ nowMs: now, sync: null }));
    expect(summarizeChain({ node: boot, pipelines: [], gaps: [], sources: [] }).worst).toBe("info");
  });
});
