import { describe, expect, it } from "vitest";

import { FeeTierBackfiller } from "./FeeTierBackfiller";
import { META_DEX_LAST_BLOCK } from "../indexer/dexLivePriority";
import type { Pair } from "../types";

/**
 * The backfill walks ~44k V3 pools reading an immutable `fee()` off each one, so
 * its cost is round-trip latency rather than compute. It used to issue those one
 * at a time AND re-check the live-lag gate before every single pool — and that
 * gate calls getBlockNumber(), so half the RPC round-trips were spent asking
 * permission rather than doing work, with the indexer's ~61-wide concurrency
 * budget sitting idle.
 *
 * These pin the two properties that fixed it: reads go out in batches, and the
 * gate is consulted once per batch rather than once per pool.
 */

const BATCH_SIZE = 30;

function pair(address: string, version: "v2" | "v3"): Pair {
  return {
    address,
    token0: "0xaaaa000000000000000000000000000000000000",
    token1: "0xbbbb000000000000000000000000000000000000",
    factory: "0xfac0000000000000000000000000000000000000",
    createdBlock: 1,
    reserve0: "0",
    reserve1: "0",
    version,
    sqrtPriceX96: null,
    feeTier: null,
    lastBlock: 1,
    lastTs: 1_700_000_000,
  };
}

interface Harness {
  upserted: Pair[];
  feeCalls: string[];
  headCalls: number;
  maxInFlight: number;
  run: () => Promise<void>;
}

function harness(opts: {
  pairs: Pair[];
  /** Addresses whose fee() rejects. */
  failing?: Set<string>;
  /** Blocks behind head; the gate yields above 500. */
  lag?: number;
}): Harness {
  const upserted: Pair[] = [];
  const feeCalls: string[] = [];
  let headCalls = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  const noop = async () => {};
  const lag = opts.lag ?? 0;

  const backfiller = new FeeTierBackfiller(
    {
      list: async () => opts.pairs,
      upsert: async (p: Pair) => {
        upserted.push(p);
      },
    } as never,
    {
      getFeeTier: async (address: string) => {
        feeCalls.push(address);
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        // Yield so concurrent callers actually overlap before any resolves.
        await new Promise((r) => setTimeout(r, 0));
        inFlight--;
        if (opts.failing?.has(address)) throw new Error("no fee() on this pool");
        return 500;
      },
    } as never,
    {
      getBlockNumber: async () => {
        headCalls++;
        return 1_000 + lag;
      },
    } as never,
    { getNumber: (key: string) => (key === META_DEX_LAST_BLOCK ? 1_000 : undefined) } as never,
    { child: () => ({ info: noop, warn: noop, error: noop, debug: noop }) } as never,
  );

  return {
    upserted,
    feeCalls,
    get headCalls() {
      return headCalls;
    },
    get maxInFlight() {
      return maxInFlight;
    },
    run: () => backfiller.run(),
  };
}

describe("FeeTierBackfiller", () => {
  it("fills V2 tiers without touching the chain", async () => {
    const h = harness({ pairs: [pair("0x1", "v2"), pair("0x2", "v2")] });
    await h.run();

    expect(h.feeCalls).toEqual([]);
    expect(h.headCalls).toBe(0);
    expect(h.upserted.map((p) => p.feeTier)).toEqual([3000, 3000]);
  });

  it("checks the live-lag gate once per batch, not once per pool", async () => {
    const pools = Array.from({ length: 70 }, (_, i) => pair(`0x${i}`, "v3"));
    const h = harness({ pairs: pools });
    await h.run();

    expect(h.feeCalls).toHaveLength(70);
    // 70 pools at 30 per batch is 3 batches. The per-pool version made 70 of these.
    expect(h.headCalls).toBe(Math.ceil(70 / BATCH_SIZE));
  });

  it("issues the reads in a batch concurrently", async () => {
    const pools = Array.from({ length: BATCH_SIZE }, (_, i) => pair(`0x${i}`, "v3"));
    const h = harness({ pairs: pools });
    await h.run();

    expect(h.maxInFlight).toBe(BATCH_SIZE);
  });

  it("keeps a null tier for a pool that will not answer fee()", async () => {
    const h = harness({
      pairs: [pair("0xgood", "v3"), pair("0xbad", "v3")],
      failing: new Set(["0xbad"]),
    });
    await h.run();

    expect(h.upserted).toHaveLength(1);
    expect(h.upserted[0]!.address).toBe("0xgood");
    expect(h.upserted[0]!.feeTier).toBe(500);
  });

  it("reads the most recently traded pools first", async () => {
    const stale = { ...pair("0xstale", "v3"), lastTs: 1 };
    const fresh = { ...pair("0xfresh", "v3"), lastTs: 9_999 };
    const h = harness({ pairs: [stale, fresh] });
    await h.run();

    expect(h.feeCalls).toEqual(["0xfresh", "0xstale"]);
  });

  it("does no chain work when every pair already has a tier", async () => {
    const done = { ...pair("0x1", "v3"), feeTier: 3000 };
    const h = harness({ pairs: [done] });
    await h.run();

    expect(h.feeCalls).toEqual([]);
    expect(h.upserted).toEqual([]);
  });
});
