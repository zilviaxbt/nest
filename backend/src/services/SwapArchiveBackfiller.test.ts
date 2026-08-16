import { describe, expect, it } from "vitest";

import {
  META_SWAP_ARCHIVE_BACKFILLED,
  META_SWAP_ARCHIVE_FLOOR,
  META_SWAP_ARCHIVE_HOT_DONE,
  SwapArchiveBackfiller,
} from "./SwapArchiveBackfiller";
import {
  META_DEX_BACKFILL_FLOOR,
  META_DEX_LAST_BLOCK,
} from "../indexer/dexLivePriority";
import type { ArchivedSwap } from "../interfaces";
import type { Pair, Swap } from "../types";

/**
 * Phase B walks genesis-to-head in 2000-block getLogs chunks, and used to await
 * one getBlockTimestamp per previously-unseen block INSIDE the log loop — up to
 * 2000 sequential paced RPCs (~a minute) per chunk on this sub-second-block
 * chain, before a single row landed.
 *
 * These pin the properties that fixed it: the chunk's distinct blocks are
 * resolved once each (not once per log), the fetches actually overlap at the
 * configured TIMESTAMP_CONCURRENCY, rows still carry their own block's exact
 * timestamp, and a block whose fetch fails only loses its own logs — the chunk
 * (and the run) keeps going, matching how an undecodable log is skipped.
 */

const HEAD = 100;
const TS_BASE = 1_700_000_000;
const PAIR = `0x${"ab".repeat(20)}`;
const TOKEN0 = "0xaaaa000000000000000000000000000000000000";
const WNATIVE = "0xbbbb000000000000000000000000000000000000";
const TRADER = `0x${"cd".repeat(20)}`;

const PAIR_ROW: Pair = {
  address: PAIR,
  token0: TOKEN0,
  token1: WNATIVE,
  factory: "0xfac0000000000000000000000000000000000000",
  createdBlock: 1,
  reserve0: "0",
  reserve1: "0",
  version: "v2",
  sqrtPriceX96: null,
  feeTier: null,
  lastBlock: 1,
  lastTs: TS_BASE,
};

interface FakeLog {
  address: string;
  blockNumber: number;
  index: number;
  transactionHash: string;
}

interface Harness {
  inserted: ArchivedSwap[];
  tsCalls: number[];
  maxInFlight: number;
  meta: Map<string, string>;
  /** Per-swap deltas that reached the trader-stats store (the additive rollup). */
  rolled: Array<{ trader: string }>;
  recentByPairCalls: number;
  run: () => Promise<void>;
}

function harness(opts: {
  /** Block number of each Swap log in the chunk (repeats = same block). */
  blocks: number[];
  /** Blocks whose getBlockTimestamp rejects. */
  failing?: Set<number>;
  concurrency?: number;
  /** (txHash, logIndex) keys pre-existing in the archive (live-indexed rows). */
  seedArchive?: Array<[string, number]>;
  /** Hot `swaps` rows served to Phase A. */
  hotSwaps?: Swap[];
}): Harness {
  const inserted: ArchivedSwap[] = [];
  const tsCalls: number[] = [];
  const rolled: Array<{ trader: string }> = [];
  let recentByPairCalls = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  const noop = () => {};

  const logs: FakeLog[] = opts.blocks.map((block, i) => ({
    address: PAIR,
    blockNumber: block,
    index: i,
    transactionHash: `0xtx${i}`,
  }));

  // Gates open from the start: live lag 0, DEX history floor already reached.
  const meta = new Map<string, string>();
  meta.set(META_DEX_LAST_BLOCK, String(HEAD));
  meta.set(META_DEX_BACKFILL_FLOOR, "0");

  // Honors the real archive contract: PK-deduped, reporting only fresh keys.
  const archiveKeys = new Set<string>((opts.seedArchive ?? []).map(([t, l]) => `${t}:${l}`));

  const backfiller = new SwapArchiveBackfiller(
    {
      getBlockNumber: async () => HEAD,
      getLogs: async () => logs,
      getBlockTimestamp: async (block: number) => {
        tsCalls.push(block);
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        // Yield so concurrent fetches actually overlap before any resolves.
        await new Promise((r) => setTimeout(r, 0));
        inFlight--;
        if (opts.failing?.has(block)) throw new Error("timestamp unavailable");
        return TS_BASE + block;
      },
    } as never,
    {
      decode: (log: FakeLog) => ({
        block: log.blockNumber,
        ts: 0,
        blockHash: "0xblock",
        txHash: log.transactionHash,
        logIndex: log.index,
        contract: log.address,
        event: "Swap",
        signature: "Swap(address,uint256,uint256,uint256,uint256,address)",
        abi: "UniswapV2Pair",
        args: {
          sender: TRADER,
          to: TRADER,
          amount0In: "0",
          amount1In: "5",
          amount0Out: "3",
          amount1Out: "0",
        },
      }),
    } as never,
    {
      distinctPairs: async () => [PAIR],
      recentByPair: async () => {
        recentByPairCalls++;
        return opts.hotSwaps ?? [];
      },
    } as never,
    {
      insertMany: async (rows: ArchivedSwap[]) => {
        const fresh = rows.filter((r) => !archiveKeys.has(`${r.txHash}:${r.logIndex}`));
        for (const r of fresh) archiveKeys.add(`${r.txHash}:${r.logIndex}`);
        inserted.push(...fresh);
        return fresh.map((r) => ({ txHash: r.txHash, logIndex: r.logIndex }));
      },
    } as never,
    {
      applyMany: async (deltas: Array<{ trader: string }>) => {
        rolled.push(...deltas);
      },
    } as never,
    { get: async () => PAIR_ROW, list: async () => [PAIR_ROW] } as never,
    {
      get: async (key: string) => meta.get(key),
      set: async (key: string, value: string) => {
        meta.set(key, value);
      },
      getNumber: async (key: string) => {
        const value = meta.get(key);
        return value === undefined ? undefined : Number(value);
      },
      setNumber: async (key: string, value: number) => {
        meta.set(key, String(value));
      },
    },
    WNATIVE,
    0, // backfillBlocks — the DEX-history gate is satisfied immediately
    opts.concurrency ?? 8,
    { child: () => ({ info: noop, warn: noop, error: noop, debug: noop }) } as never,
  );

  return {
    inserted,
    tsCalls,
    get maxInFlight() {
      return maxInFlight;
    },
    meta,
    rolled,
    get recentByPairCalls() {
      return recentByPairCalls;
    },
    run: () => backfiller.run(),
  };
}

describe("SwapArchiveBackfiller", () => {
  it("resolves each distinct block's timestamp once, not once per log", async () => {
    const h = harness({ blocks: [10, 10, 20, 20, 20, 30] });
    await h.run();

    expect([...h.tsCalls].sort((a, b) => a - b)).toEqual([10, 20, 30]);
    expect(h.inserted).toHaveLength(6);
  });

  it("issues the chunk's timestamp fetches concurrently", async () => {
    const blocks = Array.from({ length: 12 }, (_, i) => i + 1);
    const h = harness({ blocks, concurrency: 8 });
    await h.run();

    expect(h.maxInFlight).toBeGreaterThan(1);
    expect(h.maxInFlight).toBe(8);
  });

  it("stamps every archived row with its own block's exact timestamp", async () => {
    const h = harness({ blocks: [10, 20, 20, 30] });
    await h.run();

    expect(h.inserted).toHaveLength(4);
    for (const row of h.inserted) {
      expect(row.ts).toBe(TS_BASE + row.block);
    }
    expect(h.inserted.map((r) => r.block).sort((a, b) => a - b)).toEqual([10, 20, 20, 30]);
  });

  it("fails the chunk when a block timestamp cannot be resolved, so a retry fills it", async () => {
    // A block that exists always has a timestamp — a post-retry failure is an
    // RPC outage. Skipping would punch a permanent, silent hole in the archive;
    // instead the chunk fails, the floor does NOT advance past it, and the next
    // pass retries. Completeness beats liveness for a permanent-archive fill.
    const h = harness({ blocks: [10, 20, 30], failing: new Set([20]) });
    await h.run();

    expect(h.meta.get(META_SWAP_ARCHIVE_BACKFILLED)).toBeUndefined();
    const floor = h.meta.get(META_SWAP_ARCHIVE_FLOOR);
    expect(floor === undefined || Number(floor) <= 20).toBe(true);
  });
});

/** A hot `swaps` row as Phase A reads it (already valued by the live indexer). */
function hotSwap(txHash: string, logIndex: number): Swap {
  return {
    id: `${50}-${logIndex}`,
    pair: PAIR,
    block: 50,
    ts: TS_BASE + 50,
    txHash,
    logIndex,
    sender: TRADER,
    recipient: TRADER,
    amount0In: "0",
    amount1In: "5",
    amount0Out: "3",
    amount1Out: "0",
    price: 1,
    priceUsd: 1,
    amountNative: 1,
    amountUsd: 1,
  };
}

/**
 * The rollup-inflation guard and the per-phase checkpoints.
 *
 * pair_trader_stats is ADDITIVE with no memory of which swaps it folded in.
 * Phase A used to re-apply up to 5000 hot swaps per pair into it on EVERY boot
 * — each restart inflated every trader's volume a little more. The archive's
 * (tx_hash, log_index) PK already knew which rows were genuinely new; these pin
 * that ONLY those feed the rollup, in both phases, and that the phases
 * checkpoint so the completion flag is reachable across restarts.
 */
describe("SwapArchiveBackfiller fresh-only rollup + checkpoints", () => {
  it("Phase A feeds the trader rollup only hot swaps the archive did not already hold", async () => {
    const h = harness({
      blocks: [],
      hotSwaps: [hotSwap("0xhot0", 0), hotSwap("0xhot1", 1)],
      // 0xhot0 was archived by the live indexer already — a restart re-reads it.
      seedArchive: [["0xhot0", 0]],
    });
    await h.run();

    // Only the genuinely-new row reached the additive rollup.
    expect(h.rolled).toHaveLength(1);
    expect(h.inserted.map((r) => r.txHash)).toEqual(["0xhot1"]);
  });

  it("Phase B feeds the trader rollup only log-derived rows the archive did not already hold", async () => {
    // Log 0 (0xtx0) overlaps rows the hot phase / live indexer archived.
    const h = harness({ blocks: [10, 20], seedArchive: [["0xtx0", 0]] });
    await h.run();

    expect(h.inserted.map((r) => r.txHash)).toEqual(["0xtx1"]);
    expect(h.rolled).toHaveLength(1);
  });

  it("checkpoints the hot phase: a later run skips it entirely", async () => {
    const h = harness({ blocks: [10], hotSwaps: [hotSwap("0xhot0", 0)] });
    await h.run();
    expect(h.meta.get(META_SWAP_ARCHIVE_HOT_DONE)).toBe("1");
    expect(h.recentByPairCalls).toBe(1);

    await h.run();
    // Second run went straight to the log walk — no hot re-read at all.
    expect(h.recentByPairCalls).toBe(1);
  });

  it("reaches the completion flag on a LATER run after a failed one (resume, not restart)", async () => {
    // Run 1 dies mid-Phase-B (timestamp outage). The old code only set the
    // flag after a zero-error genesis-to-head walk in ONE process lifetime, so
    // any long deployment restarted forever without ever completing.
    const failing = new Set([20]);
    const h = harness({ blocks: [10, 20], failing });
    await h.run();
    expect(h.meta.get(META_SWAP_ARCHIVE_BACKFILLED)).toBeUndefined();
    // The hot phase's checkpoint survived the Phase B failure.
    expect(h.meta.get(META_SWAP_ARCHIVE_HOT_DONE)).toBe("1");

    // The outage clears; the next boot resumes and completes.
    failing.clear();
    await h.run();
    expect(h.meta.get(META_SWAP_ARCHIVE_BACKFILLED)).toBe("1");
    // And the retried chunk did not double-feed the rollup: two swaps, two
    // deltas, despite both runs walking the same logs.
    expect(h.rolled).toHaveLength(2);
    expect(h.inserted).toHaveLength(2);
  });
});
