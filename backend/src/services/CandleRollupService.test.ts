import { describe, expect, it } from "vitest";

import { PERSISTED_CANDLE_INTERVALS } from "../database/repositories/CandleRepository";
import type { CandleBucketDelta } from "../interfaces";
import { makeEnv } from "../test/kit";
import type { Swap } from "../types";
import { CandleRollupService } from "./CandleRollupService";

/**
 * Regression cover for the batched candle fold.
 *
 * Two ordering hazards and one unit hazard are pinned here:
 *
 *  - WITHIN a flush, the batch arrives in COMPLETION order (LogPoller
 *    dispatches with mapWithConcurrency), so open/close must be chosen by
 *    explicit (block, logIndex), never array position.
 *  - ACROSS flushes, batches legitimately arrive out of CHAIN order
 *    (GapReplayer drains skipped ranges after the live tail passed them; the
 *    history backfill walks backward), so each delta carries the chain
 *    position of its open/close swap and the store settles both by position —
 *    a replayed old batch must never overwrite the true close.
 *  - The candle series is USD-denominated and single-unit: a swap without a
 *    USD valuation is SKIPPED (price and volume), never folded in as a
 *    native-ratio number.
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

  it("carries the chain position of the open/close swaps on every delta", async () => {
    // The positions are what the store's out-of-order guard compares against —
    // without them a replayed old batch is indistinguishable from fresh data.
    const { calls, service } = capture();
    await service.applyMany([
      swap({ block: 102, logIndex: 7, priceUsd: 5 }),
      swap({ block: 101, logIndex: 3, priceUsd: 3 }),
    ]);

    const [minute] = deltasFor(calls, 60);
    expect(minute.openBlock).toBe(101);
    expect(minute.openLogIndex).toBe(3);
    expect(minute.closeBlock).toBe(102);
    expect(minute.closeLogIndex).toBe(7);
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

  it("SKIPS a swap without USD pricing — no native-ratio price substitution", async () => {
    // A USD-pricing outage must produce an honest gap, not a candle whose
    // low/high mix a ~1e-x native ratio into a USD series forever. The swap
    // has a perfectly good ratio price (5) — it must still be excluded.
    const { calls, service } = capture();
    await service.applyMany([
      swap({ block: 100, price: 5, priceUsd: null, amountNative: 3, amountUsd: null }),
    ]);
    expect(calls).toHaveLength(0);
  });

  it("skips the volume of an unpriced swap too — never amountNative", async () => {
    // One priced swap + one USD-blind swap in the same bucket: the candle keeps
    // the priced swap's shape, and the outage swap contributes NOTHING (its
    // native amount must not leak into the USD volume sum).
    const { calls, service } = capture();
    await service.applyMany([
      swap({ block: 100, priceUsd: 4, amountUsd: 25 }),
      swap({
        block: 101,
        id: "101-0",
        price: 0.000004,
        priceUsd: null,
        amountNative: 999,
        amountUsd: null,
      }),
    ]);

    const [minute] = deltasFor(calls, 60);
    expect([minute.open, minute.high, minute.low, minute.close]).toEqual([4, 4, 4, 4]);
    expect(minute.volume).toBe(25);
    // The unpriced swap also cannot claim the close position.
    expect(minute.closeBlock).toBe(100);
  });

  it("counts a USD-priced swap with missing amountUsd as zero volume, not native", async () => {
    const { calls, service } = capture();
    await service.applyMany([swap({ priceUsd: 4, amountUsd: null, amountNative: 7 })]);
    expect(deltasFor(calls, 60)[0].volume).toBe(0);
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

  it("skips zero and negative USD prices — a $0 print must never own a candle low", async () => {
    // 0 is finite, so the finiteness check alone lets a malformed swap (zero
    // WETH-side raw amount → priceUsd 0) through, and the monotonic MIN would
    // pin the bucket's low at 0 forever (2026-08-21 wick post-mortem). A
    // priced swap in the same bucket keeps its honest shape.
    const { calls, service } = capture();
    await service.applyMany([
      swap({ block: 100, priceUsd: 4, amountUsd: 25 }),
      swap({ block: 101, id: "101-0", priceUsd: 0, amountUsd: 10 }),
      swap({ block: 102, id: "102-0", priceUsd: -1, amountUsd: 10 }),
    ]);
    const [minute] = deltasFor(calls, 60);
    expect([minute.open, minute.high, minute.low, minute.close]).toEqual([4, 4, 4, 4]);
    expect(minute.volume).toBe(25);
  });
});

describe("CandleRollupService against the SQLite backend", () => {
  it("settles open/close by chain position across flushes, not by write order", async () => {
    const { repos } = makeEnv();
    const service = new CandleRollupService(repos.candles);

    // Flush 1 creates the bucket at block 100.
    await service.applyMany([swap({ block: 100, priceUsd: 4, amountUsd: 10 })]);
    // Flush 2 contains a chain-EARLIER swap (block 99): under the position
    // guard it CLAIMS the open (the bucket-creating write was not the chain
    // first), while block 101 claims the close.
    await service.applyMany([
      swap({ block: 101, id: "101-0", priceUsd: 9, amountUsd: 20 }),
      swap({ block: 99, id: "99-0", priceUsd: 2, amountUsd: 5 }),
    ]);

    const bucket = TS - (TS % 60);
    const [candle] = await repos.candles.list(PAIR, 60, bucket, bucket);
    expect(candle).toBeDefined();
    expect(candle.open).toBe(2); // block 99 — chain-earliest across all flushes
    expect(candle.close).toBe(9); // block 101 — chain-latest across all flushes
    expect(candle.high).toBe(9);
    expect(candle.low).toBe(2);
    expect(candle.volume).toBe(35);
  });

  it("an out-of-order replayed batch cannot overwrite the true open/close", async () => {
    // The GapReplayer scenario the guards exist for: the live tail already
    // wrote the bucket from blocks 200-201, then a skipped older range
    // (blocks 90-99) replays THROUGH THE SAME PATH afterwards. Before the
    // guards, close was last-write-wins and the replay permanently rewrote the
    // bucket's close to a chain-ancient price.
    const { repos } = makeEnv();
    const service = new CandleRollupService(repos.candles);

    await service.applyMany([
      swap({ block: 200, id: "200-0", priceUsd: 10, amountUsd: 10 }),
      swap({ block: 201, id: "201-0", priceUsd: 12, amountUsd: 10 }),
    ]);
    // Replayed old batch: chain-earlier, so it may claim OPEN but never CLOSE.
    await service.applyMany([
      swap({ block: 99, id: "99-0", priceUsd: 2, amountUsd: 5 }),
      swap({ block: 90, id: "90-0", priceUsd: 3, amountUsd: 5 }),
    ]);

    const bucket = TS - (TS % 60);
    const [candle] = await repos.candles.list(PAIR, 60, bucket, bucket);
    expect(candle.open).toBe(3); // block 90 — true chain open
    expect(candle.close).toBe(12); // block 201 — the replay did NOT rewrite it
    expect(candle.low).toBe(2); // additive widen still applies
    expect(candle.high).toBe(12);
    expect(candle.volume).toBe(30); // replay volume still accumulates

    // And a genuinely newer flush still advances the close afterwards.
    await service.applyMany([swap({ block: 300, id: "300-0", priceUsd: 7, amountUsd: 1 })]);
    const [after] = await repos.candles.list(PAIR, 60, bucket, bucket);
    expect(after.close).toBe(7);
    expect(after.open).toBe(3);
  });

  it("claims NULL-guard rows (pre-guard/legacy) on the first position-carrying write", async () => {
    // Rows written before the guard columns existed have NULL positions =
    // "unknown". The first real write claims both sides; afterwards the
    // normal earlier/later rules apply.
    const { repos } = makeEnv();
    const bucket = TS - (TS % 60);
    // Legacy row: seeded without positions (as the pre-guard schema left it).
    await repos.candles.upsertMany([
      { pair: PAIR, intervalSec: 60, time: bucket, open: 4, high: 4, low: 4, close: 4, volume: 10 },
    ]);

    const service = new CandleRollupService(repos.candles);
    await service.applyMany([swap({ block: 150, id: "150-0", priceUsd: 6, amountUsd: 5 })]);

    let [candle] = await repos.candles.list(PAIR, 60, bucket, bucket);
    expect(candle.open).toBe(6); // claimed — legacy position was unknown
    expect(candle.close).toBe(6);
    expect(candle.volume).toBe(15);

    // Once claimed, an older replay can take open but not close.
    await service.applyMany([swap({ block: 120, id: "120-0", priceUsd: 5, amountUsd: 5 })]);
    [candle] = await repos.candles.list(PAIR, 60, bucket, bucket);
    expect(candle.open).toBe(5);
    expect(candle.close).toBe(6);
  });
});
