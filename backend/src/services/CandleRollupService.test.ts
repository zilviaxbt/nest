import { describe, expect, it } from "vitest";

import { PERSISTED_CANDLE_INTERVALS } from "../database/repositories/CandleRepository";
import type { CandleBucketDelta } from "../interfaces";
import { makeEnv } from "../test/kit";
import type { Swap } from "../types";
import { CandleRollupService } from "./CandleRollupService";

/**
 * Regression cover for the batched candle fold.
 *
 * The flush batch reaches applyMany in COMPLETION order, not chain order — the
 * LogPoller dispatches with mapWithConcurrency, so whichever swap finished
 * valuation last sits last in the array. The old per-row path issued one
 * INSERT..ON CONFLICT per swap per interval and let `close` land on the last
 * ARRIVAL, so a scrambled batch could close a candle on a mid-bucket price.
 * These cases pin the fold: open/close chosen by (block, logIndex), volumes
 * summed, and exactly one repository call per flush.
 */

const PAIR = "0xPAIR000000000000000000000000000000000000";
const TS = 1_700_003_723; // deliberately not bucket-aligned for any interval

function swap(overrides: Partial<Swap>): Swap {
  return {
    id: "100-0",
    pair: PAIR,
    block: 100,
    ts: TS,
    txHash: "0xtx",
    logIndex: 0,
    sender: "0xsend",
    recipient: "0xrecv",
    amount0In: "0",
    amount1In: "0",
    amount0Out: "0",
    amount1Out: "0",
    price: null,
    priceUsd: 1,
    amountNative: null,
    amountUsd: 10,
    ...overrides,
  };
}

/** A rollup service over a call-capturing fake repository. */
function capture() {
  const calls: CandleBucketDelta[][] = [];
  const service = new CandleRollupService({
    touchMany: async (deltas: CandleBucketDelta[]) => {
      calls.push(deltas);
    },
  } as never);
  return { calls, service };
}

function deltasFor(calls: CandleBucketDelta[][], intervalSec: number): CandleBucketDelta[] {
  return calls.flat().filter((d) => d.intervalSec === intervalSec);
}

describe("CandleRollupService fold", () => {
  it("picks open/close by (block, logIndex), not arrival order", async () => {
    const { calls, service } = capture();
    // Completion order: chain-last first, chain-first last, plus a same-block
    // logIndex tie-break in the middle. All land in the same buckets.
    await service.applyMany([
      swap({ block: 102, logIndex: 7, priceUsd: 5 }),
      swap({ block: 102, logIndex: 0, priceUsd: 9 }),
      swap({ block: 101, logIndex: 3, priceUsd: 3 }),
    ]);

    const [minute] = deltasFor(calls, 60);
    expect(minute).toBeDefined();
    expect(minute.open).toBe(3); // block 101 — chain-earliest, arrived last
    expect(minute.close).toBe(5); // block 102 logIndex 7 — chain-latest, arrived first
    expect(minute.high).toBe(9);
    expect(minute.low).toBe(3);
    expect(minute.volume).toBe(30);
  });

  it("makes exactly one repository call per flush, not one per swap", async () => {
    const { calls, service } = capture();
    const batch = Array.from({ length: 50 }, (_, i) =>
      swap({ block: 100 + i, id: `${100 + i}-0`, priceUsd: 1 + i }),
    );
    await service.applyMany(batch);
    // The whole point of the fold: 50 swaps x 6 intervals used to be 300 round
    // trips; now it is one touchMany carrying every folded bucket.
    expect(calls).toHaveLength(1);
  });

  it("buckets each swap into all six persisted intervals", async () => {
    const { calls, service } = capture();
    await service.applyMany([swap({ priceUsd: 4, amountUsd: 25 })]);

    const deltas = calls.flat();
    expect(deltas.map((d) => d.intervalSec).sort((a, b) => a - b)).toEqual([
      ...PERSISTED_CANDLE_INTERVALS,
    ]);
    for (const d of deltas) {
      expect(d.time).toBe(TS - (TS % d.intervalSec));
      expect(d.pair).toBe(PAIR.toLowerCase());
      // Single swap: it is its own open, high, low, and close.
      expect([d.open, d.high, d.low, d.close]).toEqual([4, 4, 4, 4]);
      expect(d.volume).toBe(25);
    }
  });

  it("keeps fine buckets separate while merging the coarse ones", async () => {
    const { calls, service } = capture();
    // 90 seconds apart: different 1m buckets, same 5m (and coarser) bucket.
    await service.applyMany([
      swap({ block: 100, ts: TS, priceUsd: 2, amountUsd: 10 }),
      swap({ block: 105, id: "105-0", ts: TS + 90, priceUsd: 6, amountUsd: 20 }),
    ]);

    expect(deltasFor(calls, 60)).toHaveLength(2);
    const fiveMin = deltasFor(calls, 300);
    expect(fiveMin).toHaveLength(1);
    expect(fiveMin[0].open).toBe(2);
    expect(fiveMin[0].close).toBe(6);
    expect(fiveMin[0].volume).toBe(30);
  });

  it("prefers priceUsd over price, like the per-swap path did", async () => {
    const { calls, service } = capture();
    await service.applyMany([swap({ price: 5, priceUsd: 2 })]);
    expect(deltasFor(calls, 60)[0].close).toBe(2);
  });

  it("skips unpriceable swaps and stays silent on an all-skipped batch", async () => {
    const { calls, service } = capture();
    await service.applyMany([
      swap({ price: null, priceUsd: null }),
      swap({ price: null, priceUsd: Number.NaN }),
    ]);
    await service.applyMany([]);
    expect(calls).toHaveLength(0);
  });
});

describe("CandleRollupService against the SQLite backend", () => {
  it("keeps a bucket's open once written, while later flushes widen the rest", async () => {
    const { repos } = makeEnv();
    const service = new CandleRollupService(repos.candles);

    // Flush 1 creates the bucket: its open is now fixed.
    await service.applyMany([swap({ block: 100, priceUsd: 4, amountUsd: 10 })]);
    // Flush 2 contains a chain-EARLIER swap (block 99) — its price must widen
    // low but must NOT replace the open, which belongs to the creating write.
    await service.applyMany([
      swap({ block: 101, id: "101-0", priceUsd: 9, amountUsd: 20 }),
      swap({ block: 99, id: "99-0", priceUsd: 2, amountUsd: 5 }),
    ]);

    const bucket = TS - (TS % 60);
    const [candle] = await repos.candles.list(PAIR, 60, bucket, bucket);
    expect(candle).toBeDefined();
    expect(candle.open).toBe(4);
    expect(candle.close).toBe(9); // block 101 — chain-latest across flush 2
    expect(candle.high).toBe(9);
    expect(candle.low).toBe(2);
    expect(candle.volume).toBe(35);
  });
});
