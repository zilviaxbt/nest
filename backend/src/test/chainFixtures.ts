import type { SyncStatus } from "../interfaces";
import {
  deriveExplorerLedgerState,
  deriveGapLedgerState,
  deriveNodeState,
  derivePipelineState,
  deriveSourceState,
  summarizeChain,
  type GapLedgerSummaryInput,
  type NodeStateInput,
  type PipelineStateInput,
} from "../monitoring/chainState";
import { knownWindowsAt } from "../monitoring/knownWindows";
import type { ChainCatchUpMetrics, NodeSyncMetrics, ReplayStatusMetrics, SourceRoleMetrics } from "../monitoring/types";

/* -------------------------------------------------------------------------- */
/*  Fixtures — the three incidents this month, with the live numbers read      */
/*  read-only on 2026-09-30 (eth_syncing on the node, dex_meta, explorer meta, */
/*  ingest_gaps / explorer_gaps aggregates). Shared by the chain-state table   */
/*  tests and the dashboard smoke test so both judge the same shapes.          */
/* -------------------------------------------------------------------------- */

export const MIN = 60_000;
export const CONFIRMATIONS = 40;

export function nodeInput(over: Partial<NodeStateInput>): NodeStateInput {
  return {
    nowMs: 0,
    sync: false,
    blockNumber: null,
    sampledAt: null,
    failingSince: null,
    lastGood: null,
    headTs: null,
    headUnchangedMs: null,
    execBlocksPerSec: null,
    chainBlocksPerSec: null,
    probeError: null,
    ...over,
  };
}

/** 2026-09-30 23:11:57Z: the node re-executing after the 09-25 halt; both watermarks set on Dwellir. */
export const F0930 = (() => {
  const nowMs = Date.parse("2026-09-30T23:11:57Z");
  const sync: SyncStatus = {
    blockNum: 71_981_746,
    consensusMaxMessageCount: 76_900_015,
    executionSyncTarget: 76_900_006,
    messageOfLastBlock: 71_981_746,
  };
  const node = deriveNodeState(
    nodeInput({
      nowMs,
      sync,
      blockNumber: 71_981_746,
      sampledAt: nowMs,
      lastGood: { head: 71_981_746, at: nowMs },
      headTs: Date.parse("2026-09-25T05:35:39Z") / 1000,
      headUnchangedMs: 0,
      execBlocksPerSec: 45.8,
      chainBlocksPerSec: 10,
    }),
  );
  return {
    nowMs,
    node,
    dexWatermark: 76_875_262,
    explorerWatermark: 76_884_269,
    explorerFlushedAt: 1_790_808_347_936,
    // The 22:15:57Z trip the 22:44/22:46Z restarts erased.
    tripAt: Date.parse("2026-09-30T22:15:57.336Z"),
    tripReason: "call: RPC \"call\" failed after 3 attempt(s): read ECONNRESET",
  };
})();

/** 2026-09-30 ~23:12Z: the DEX gap ledger split at the node's executed head. */
export const LEDGER_0930: GapLedgerSummaryInput = {
  pendingRanges: 1_165,
  pendingBlocks: 8_445_145,
  parkedRanges: 428,
  parkedBlocks: 1_703_816,
  oldestPendingFrom: 66_580_093,
  newestPendingTo: 76_875_262,
  drainableBlocks: 3_551_629,
  blockedBlocks: 4_893_516,
};

/** The explorer's one healer range on 2026-09-30 (it cannot split at the node head). */
export const EXPLORER_LEDGER_0930: GapLedgerSummaryInput = {
  pendingRanges: 1,
  pendingBlocks: 5_009_189,
  parkedRanges: 0,
  parkedBlocks: 0,
  oldestPendingFrom: 71_852_407,
  newestPendingTo: 76_861_595,
  drainableBlocks: null,
  blockedBlocks: null,
};

/** 2026-09-20 (found): the 09-15 freeze — eth_syncing false, head 5d 3h old, both tails "synced, lag 40". */
export const F0915 = (() => {
  const nowMs = Date.parse("2026-09-20T12:00:00Z");
  const head = 70_000_000; // illustrative height; the shape is what matters
  const node = deriveNodeState(
    nodeInput({
      nowMs,
      sync: false,
      blockNumber: head,
      sampledAt: nowMs,
      lastGood: { head, at: nowMs },
      headTs: nowMs / 1000 - (5 * 86_400 + 3 * 3_600),
      headUnchangedMs: 10 * MIN,
      execBlocksPerSec: 0,
      chainBlocksPerSec: 0,
    }),
  );
  return { nowMs, head, node };
})();

/** 2026-09-30 06:00Z: the 09-25 execution halt — eth_syncing an object, consensus current, blockNum frozen. */
export function f0925(unchangedMs: number): NodeSyncMetrics {
  const nowMs = Date.parse("2026-09-30T06:00:00Z");
  return deriveNodeState(
    nodeInput({
      nowMs,
      sync: {
        blockNum: 71_826_526,
        consensusMaxMessageCount: 76_790_009,
        executionSyncTarget: 76_790_000,
        messageOfLastBlock: 71_826_526,
      },
      blockNumber: 71_826_526,
      sampledAt: nowMs,
      lastGood: { head: 71_826_526, at: nowMs },
      headTs: Date.parse("2026-09-25T01:00:00Z") / 1000,
      headUnchangedMs: unchangedMs,
      execBlocksPerSec: 0,
      chainBlocksPerSec: 10,
    }),
  );
}
export const F0925_NOW = Date.parse("2026-09-30T06:00:00Z");

export function pipelineInput(
  over: Partial<PipelineStateInput> & Pick<PipelineStateInput, "node">,
): PipelineStateInput {
  return {
    id: "dex",
    nowMs: F0930.nowMs,
    watermark: null,
    sourceMode: "primary",
    confirmations: CONFIRMATIONS,
    commitStalledMs: 0,
    committedBlocksPerMin: null,
    lastCommitAt: null,
    lastFailoverAt: null,
    lastFailoverReason: null,
    ...over,
  };
}

/** A node following the chain at `head` with a fresh head (tip = head). */
export function followingNode(head: number, nowMs = F0930.nowMs): NodeSyncMetrics {
  return deriveNodeState(
    nodeInput({
      nowMs,
      sync: false,
      blockNumber: head,
      sampledAt: nowMs,
      lastGood: { head, at: nowMs },
      headTs: nowMs / 1000 - 2,
      headUnchangedMs: 0,
      execBlocksPerSec: 10,
      chainBlocksPerSec: 10,
    }),
  );
}

/* -------------------------------------------------------------------------- */
/*  Whole chain blocks, assembled the way MetricsService.buildChain does it.   */
/* -------------------------------------------------------------------------- */

export type Incident = "0915" | "0925" | "0930";

function replayStatus(nowMs: number, over: Partial<ReplayStatusMetrics["gate"]>): ReplayStatusMetrics {
  return {
    startedAt: nowMs - 30 * MIN,
    activeRange: { from: 66_580_093, to: 66_700_000 },
    chunkFrom: 66_600_093,
    chunkSize: 2_000,
    lastChunkAt: nowMs - 20_000,
    chunksPerMin: 7.5,
    gate: {
      dex: "pass",
      dexLag: 40,
      dexYield: 500,
      dexResume: 350,
      explorer: "pass",
      explorerLag: 300,
      explorerYield: 2_000,
      explorerResume: 500,
      waitingOn: null,
      waitingSince: null,
      at: nowMs,
      ...over,
    },
    lastParkAt: null,
    lastParkReason: null,
    backlog: null,
  };
}

function source(
  nowMs: number,
  node: NodeSyncMetrics,
  role: string,
  over: Partial<Parameters<typeof deriveSourceState>[0]> = {},
): SourceRoleMetrics {
  return deriveSourceState({
    nowMs,
    role,
    mode: "primary",
    since: nowMs - 25 * MIN,
    updatedAt: nowMs - 5_000,
    stale: false,
    lastFailoverReason: null,
    primaryKind: "self-hosted-node",
    nodeState: node.state,
    nodeBehindTip: node.behindTip,
    ...over,
  });
}

/**
 * The incident's whole `chain` block: 09-15 frozen node (eth_syncing false),
 * 09-25 execution halt (progress object, head unmoving), 09-30 both tails
 * parked above a re-executing node with the indexer's breaker reset by restart.
 */
export function incidentChain(which: Incident): ChainCatchUpMetrics {
  let nowMs: number;
  let node: NodeSyncMetrics;
  let dexWatermark: number;
  let explorerWatermark: number;
  let explorerExtra: Partial<PipelineStateInput>;
  let dexLedger: GapLedgerSummaryInput | null;
  let dexLedgerRun: { replayBlocksPerMin: number; lastChunkAt: number | null };
  let explorerLedger: GapLedgerSummaryInput | null;
  let replay: ReplayStatusMetrics | null;
  let roles: (n: NodeSyncMetrics, at: number) => SourceRoleMetrics[];

  if (which === "0915") {
    nowMs = F0915.nowMs;
    node = F0915.node;
    dexWatermark = F0915.head - 40;
    explorerWatermark = F0915.head;
    explorerExtra = { commitStalledMs: 5 * 86_400_000 };
    dexLedger = {
      pendingRanges: 0,
      pendingBlocks: 0,
      parkedRanges: 0,
      parkedBlocks: 0,
      oldestPendingFrom: null,
      newestPendingTo: null,
      drainableBlocks: 0,
      blockedBlocks: 0,
    };
    dexLedgerRun = { replayBlocksPerMin: 0, lastChunkAt: null };
    explorerLedger = null;
    replay = null;
    roles = (n, at) => [source(at, n, "indexer"), source(at, n, "explorer")];
  } else if (which === "0925") {
    nowMs = F0925_NOW;
    node = f0925(10 * MIN);
    dexWatermark = 71_826_526 - 40;
    explorerWatermark = 71_826_526;
    explorerExtra = { commitStalledMs: 10 * MIN };
    // Everything owed sits above the halted head.
    dexLedger = { ...LEDGER_0930, oldestPendingFrom: 71_900_000, drainableBlocks: 0, blockedBlocks: LEDGER_0930.pendingBlocks };
    dexLedgerRun = { replayBlocksPerMin: 0, lastChunkAt: F0925_NOW - 30 * MIN };
    explorerLedger = EXPLORER_LEDGER_0930;
    replay = replayStatus(F0925_NOW, { explorer: "stood-down", explorerLag: null });
    roles = (n, at) => [
      source(at, n, "indexer"),
      source(at, n, "explorer"),
      source(at, n, "api", {
        mode: "fallback",
        since: at - 2 * 60 * MIN,
        lastFailoverReason: "getBlockNumber: read ECONNRESET",
      }),
    ];
  } else {
    nowMs = F0930.nowMs;
    node = F0930.node;
    dexWatermark = F0930.dexWatermark;
    explorerWatermark = F0930.explorerWatermark;
    explorerExtra = {
      lastCommitAt: F0930.explorerFlushedAt,
      committedBlocksPerMin: 0,
      commitStalledMs: 26 * MIN,
    };
    dexLedger = LEDGER_0930;
    dexLedgerRun = { replayBlocksPerMin: 250, lastChunkAt: F0930.nowMs - 20_000 };
    explorerLedger = EXPLORER_LEDGER_0930;
    replay = replayStatus(F0930.nowMs, {});
    roles = (n, at) => [
      source(at, n, "indexer", {
        priorFallback: {
          since: F0930.tripAt,
          reason: "call: read ECONNRESET",
          resetAt: Date.parse("2026-09-30T22:46:09Z"),
        },
      }),
      source(at, n, "explorer"),
    ];
  }

  const dex = derivePipelineState(pipelineInput({ nowMs, node, watermark: dexWatermark }));
  const explorer = derivePipelineState(
    pipelineInput({ id: "explorer", nowMs, node, watermark: explorerWatermark, coreIndexerEnabled: true, ...explorerExtra }),
  );
  const dexGaps = deriveGapLedgerState({
    nowMs,
    summary: dexLedger,
    summaryAt: nowMs,
    drainBlocksPerMin: null,
    replayBlocksPerMin: dexLedgerRun.replayBlocksPerMin,
    lastChunkAt: dexLedgerRun.lastChunkAt,
    replayStartedAt: nowMs - 30 * MIN,
    hold: null,
  });
  const explorerGaps = deriveExplorerLedgerState({
    nowMs,
    summary: explorerLedger,
    summaryAt: nowMs,
    drainBlocksPerMin: explorerLedger !== null ? 52 : null,
  });
  const sourceRoles = roles(node, nowMs);
  const summary = summarizeChain({ node, pipelines: [dex, explorer], gaps: [dexGaps, explorerGaps], sources: sourceRoles });
  return {
    node,
    pipelines: { dex, explorer },
    gaps: { dex: dexGaps, explorer: explorerGaps, replay },
    sources: {
      roles: sourceRoles,
      anyFallback: sourceRoles.some((r) => r.state === "fallback"),
      anyReset: sourceRoles.some((r) => r.state === "reset-by-restart"),
    },
    listings: null,
    windows: knownWindowsAt(nowMs),
    summary,
  };
}
