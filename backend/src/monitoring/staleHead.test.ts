import { describe, expect, it } from "vitest";

import { deriveNodeState, type NodeStateInput } from "./chainState";
import { CHAIN_HEAD_STALE_SEC, formatHeadAge, staleHeadMessage } from "./MetricsService";

/**
 * The stale-head rule's constants (2026-09-15 incident: a frozen node answers
 * RPC perfectly, so lag rules read "synced" against a five-day-old head; wall
 * clock is the reference that cannot freeze with the node).
 */
describe("stale chain head", () => {
  it("keeps the threshold minutes-scale — never tight enough to page on jitter", () => {
    // ~10 blk/s chain: 300s of head silence is thousands of missing blocks.
    expect(CHAIN_HEAD_STALE_SEC).toBeGreaterThanOrEqual(120);
    expect(CHAIN_HEAD_STALE_SEC).toBeLessThanOrEqual(900);
  });

  it("formats the age human-sized for the alert line", () => {
    expect(formatHeadAge(7 * 60)).toBe("7m");
    expect(formatHeadAge(4 * 3_600 + 12 * 60)).toBe("4h 12m");
    expect(formatHeadAge(2 * 86_400 + 3 * 3_600)).toBe("2d 3h");
    // The incident itself: five days reads as days, unmistakably.
    expect(formatHeadAge(5 * 86_400)).toBe("5d 0h");
  });
});

/** The message body says what the node itself reports; the headline never moves. */
describe("stale chain head — message per node state", () => {
  const NOW = 1_790_809_917_000; // 2026-09-30T23:11:57Z
  const HEAD_TS = 1_790_314_539; // 2026-09-25 05:35:39Z — 5d 17h before NOW
  const AGE = Math.floor(NOW / 1000) - HEAD_TS;

  function node(over: Partial<NodeStateInput>) {
    return deriveNodeState({
      nowMs: NOW,
      sync: null,
      blockNumber: null,
      sampledAt: NOW,
      failingSince: null,
      lastGood: null,
      headTs: HEAD_TS,
      headUnchangedMs: 0,
      execBlocksPerSec: null,
      chainBlocksPerSec: null,
      probeError: null,
      ...over,
    });
  }

  const headline = (m: string) => m.split(" — ")[0];

  it("09-30 shape (re-executing): says so, with head → tip, the net rate and the ETA", () => {
    const n = node({
      sync: {
        blockNum: 71_981_746,
        consensusMaxMessageCount: 76_900_015,
        executionSyncTarget: 76_900_006,
        messageOfLastBlock: 71_981_746,
      },
      headUnchangedMs: 15_000,
      execBlocksPerSec: 45.8,
      chainBlocksPerSec: 10,
    });
    expect(n.state).toBe("catching-up");
    const m = staleHeadMessage(AGE, n, NOW, 15_000);
    expect(headline(m)).toBe("CHAIN HEAD IS STALE");
    expect(m).toContain("5d 17h old");
    expect(m).toContain("re-executing history (71,981,746 → 76,900,006 at 35.8 blk/s net, ETA 1d 14h");
    expect(m).toContain("Lag figures below are vs the node, not the chain.");
  });

  it("re-executing but not closing on the tip, or not yet measured", () => {
    const sync = {
      blockNum: 71_981_746,
      consensusMaxMessageCount: 76_900_015,
      executionSyncTarget: 76_900_006,
      messageOfLastBlock: 71_981_746,
    };
    const slow = staleHeadMessage(AGE, node({ sync, execBlocksPerSec: 8, chainBlocksPerSec: 10 }), NOW);
    expect(slow).toContain("executing 8.0 blk/s — not closing on the tip");
    const unmeasured = staleHeadMessage(AGE, node({ sync }), NOW);
    expect(unmeasured).toContain("(71,981,746 → 76,900,006, execution rate not measured yet)");
  });

  it("09-15 shape (eth_syncing false, head unchanged): the existing text plus execution halted", () => {
    const n = node({ sync: false, blockNumber: 71_826_526, headUnchangedMs: 4 * 60_000 });
    expect(n.state).toBe("frozen");
    const m = staleHeadMessage(AGE, n, NOW, 4 * 60_000);
    expect(headline(m)).toBe("CHAIN HEAD IS STALE");
    expect(m).toContain("check the parent-chain RPC balance/key");
    expect(m).toContain("Its executed head has not moved for 4m — execution halted.");
  });

  it("09-25 shape (progress object, blockNum frozen): frozen reads the same way", () => {
    const n = node({
      sync: {
        blockNum: 71_826_526,
        consensusMaxMessageCount: 76_000_000,
        executionSyncTarget: 75_999_990,
        messageOfLastBlock: 71_826_526,
      },
      headUnchangedMs: 5 * 60_000,
      execBlocksPerSec: 0,
    });
    expect(n.state).toBe("frozen");
    expect(staleHeadMessage(AGE, n, NOW, 5 * 60_000)).toContain("execution halted");
  });

  it("unreachable: the node is not answering RPC", () => {
    const n = node({ failingSince: NOW - 90_000, lastGood: { head: 71_981_746, at: NOW - 90_000 } });
    expect(n.state).toBe("unreachable");
    const m = staleHeadMessage(AGE, n, NOW);
    expect(headline(m)).toBe("CHAIN HEAD IS STALE");
    expect(m).toContain("the node is not answering RPC");
  });

  it("no chain block (older snapshot) or a following node: the original text", () => {
    const original = staleHeadMessage(AGE, null, NOW);
    expect(original).toContain("The node has stopped following the chain");
    expect(original).toContain("Lag figures are meaningless until this clears.");
    const following = node({ sync: false, blockNumber: 71_981_746, headTs: Math.floor(NOW / 1000) - 2 });
    expect(following.state).toBe("following");
    expect(staleHeadMessage(AGE, following, NOW)).toBe(original);
  });
});
