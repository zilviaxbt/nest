import { describe, expect, it } from "vitest";

import type { PairHourlyDelta } from "../interfaces";
import { makeEnv } from "../test/kit";
import type { Swap } from "../types";
import { VolumeRollupService } from "./VolumeRollupService";

/**
 * Regression cover for the batched hourly fold — same ordering hazards as the
 * candle fold (see CandleRollupService.test.ts): batches arrive in COMPLETION
 * order within a flush and out of CHAIN order across flushes (GapReplayer), so
 * priceOpen/priceClose come from explicit (block, logIndex) comparisons and
 * every delta carries those positions for the store's guard. And the same unit
 * rule: pair_hourly prices are NATIVE-RATIO terms — priceUsd is never
 * substituted in.
 */

const PAIR_A = "0xAAAA000000000000000000000000000000000000";
const PAIR_B = "0xbbbb000000000000000000000000000000000000";
const TS = 1_700_003_723;
const HOUR = TS - (TS % 3600);

function swap(overrides: Partial<Swap>): Swap {
  return {
    id: "100-0",
    pair: PAIR_A,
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
    price: 1,
    priceUsd: null,
    amountNative: 2,
    amountUsd: 10,
    ...overrides,
  };
}

/** A rollup service over a call-capturing fake repository. */
function capture() {
  const calls: PairHourlyDelta[][] = [];
  const service = new VolumeRollupService({
    touchMany: async (deltas: PairHourlyDelta[]) => {
      calls.push(deltas);
    },
  } as never);
  return { calls, service };
}

describe("VolumeRollupService fold", () => {
  it("folds a scrambled batch into one delta with chain-ordered open/close", async () => {
    const { calls, service } = capture();
    // Completion order: chain-last first, chain-first last.
    await service.applyMany([
      swap({ block: 102, logIndex: 7, price: 5, amountUsd: 10, amountNative: 1 }),
      swap({ block: 102, logIndex: 0, price: 9, amountUsd: 20, amountNative: 2 }),
      swap({ block: 101, logIndex: 3, price: 3, amountUsd: 30, amountNative: 3 }),
    ]);

    expect(calls).toHaveLength(1);
    expect(calls[0]).toHaveLength(1);
    const d = calls[0][0];
    expect(d.pair).toBe(PAIR_A.toLowerCase());
    expect(d.hour).toBe(HOUR);
    expect(d.txCount).toBe(3);
    expect(d.volumeUsd).toBe(60);
    expect(d.volumeNative).toBe(6);
    expect(d.priceOpen).toBe(3); // block 101 — chain-earliest, arrived last
    expect(d.priceClose).toBe(5); // block 102 logIndex 7 — chain-latest, arrived first
    // Positions ride along for the store's out-of-order guard.
    expect(d.openBlock).toBe(101);
    expect(d.openLogIndex).toBe(3);
    expect(d.closeBlock).toBe(102);
    expect(d.closeLogIndex).toBe(7);
  });

  it("keeps (pair, hour) buckets separate but still makes one call per flush", async () => {
    const { calls, service } = capture();
    await service.applyMany([
      swap({ block: 100 }),
      swap({ block: 101, id: "101-0", pair: PAIR_B }),
      swap({ block: 102, id: "102-0", ts: TS + 3600 }),
    ]);

    expect(calls).toHaveLength(1);
    const keys = calls[0].map((d) => `${d.pair}|${d.hour}`).sort();
    expect(keys).toEqual([
      `${PAIR_A.toLowerCase()}|${HOUR}`,
      `${PAIR_A.toLowerCase()}|${HOUR + 3600}`,
      `${PAIR_B.toLowerCase()}|${HOUR}`,
    ]);
  });

  it("never substitutes priceUsd into the native-ratio price series", async () => {
    // The old fallback (price ?? priceUsd) put a USD number inside a ratio
    // series — the mirror image of the candle rollup's unit-mixing bug. A swap
    // with no ratio price contributes NO price (and no position claim).
    const { calls, service } = capture();
    await service.applyMany([swap({ price: null, priceUsd: 7 })]);
    const d = calls[0][0];
    expect(d.priceClose).toBeNull();
    expect(d.priceOpen).toBeNull();
    expect(d.openBlock).toBeNull();
    expect(d.closeBlock).toBeNull();
    // Volume/tx still count — each volume column is single-unit on its own.
    expect(d.txCount).toBe(1);
    expect(d.volumeUsd).toBe(10);
  });

  it("prices come only from priced swaps when a batch mixes both", async () => {
    const { calls, service } = capture();
    await service.applyMany([
      swap({ block: 100, price: 4 }),
      // Chain-latest but unpriced: it must not hold close (nor its position).
      swap({ block: 101, id: "101-0", price: null, priceUsd: 9 }),
    ]);
    const d = calls[0][0];
    expect(d.txCount).toBe(2);
    expect(d.priceOpen).toBe(4);
    expect(d.priceClose).toBe(4);
    expect(d.closeBlock).toBe(100);
  });

  it("still counts volume and tx for swaps with no price at all", async () => {
    const { calls, service } = capture();
    await service.applyMany([swap({ price: null, priceUsd: null, amountUsd: 42 })]);
    const d = calls[0][0];
    expect(d.txCount).toBe(1);
    expect(d.volumeUsd).toBe(42);
    expect(d.priceOpen).toBeNull();
    expect(d.openBlock).toBeNull();
  });

  it("makes no call for an empty batch", async () => {
    const { calls, service } = capture();
    await service.applyMany([]);
    expect(calls).toHaveLength(0);
  });
});

describe("VolumeRollupService against the SQLite backend", () => {
  it("accumulates volumes across flushes and settles open/close by chain position", async () => {
    const { repos } = makeEnv();
    const service = new VolumeRollupService(repos.pairHourly);

    await service.applyMany([swap({ block: 100, price: 4, amountUsd: 10, amountNative: 1 })]);
    // Chain-earlier swap in a later flush: volumes/count add, and under the
    // position guard block 99 CLAIMS price_open (it is the true chain open).
    await service.applyMany([
      swap({ block: 101, id: "101-0", price: 9, amountUsd: 20, amountNative: 2 }),
      swap({ block: 99, id: "99-0", price: 2, amountUsd: 5, amountNative: 1 }),
    ]);

    const stats = await repos.pairHourly.rolling24h(HOUR);
    const row = stats.get(PAIR_A.toLowerCase());
    expect(row).toBeDefined();
    expect(row!.txCount).toBe(3);
    expect(row!.volumeUsd).toBe(35);
    expect(row!.volumeNative).toBe(4);
    expect(row!.priceOpen).toBe(2); // block 99 — chain-earliest overall
    expect(row!.priceClose).toBe(9); // block 101 — chain-latest overall
  });

  it("an out-of-order replayed batch cannot overwrite the true price_close", async () => {
    // GapReplayer scenario: live wrote blocks 200-201, then an older skipped
    // range (90-99) replays. It may claim open, never close.
    const { repos } = makeEnv();
    const service = new VolumeRollupService(repos.pairHourly);

    await service.applyMany([
      swap({ block: 200, id: "200-0", price: 10, amountUsd: 10 }),
      swap({ block: 201, id: "201-0", price: 12, amountUsd: 10 }),
    ]);
    await service.applyMany([
      swap({ block: 99, id: "99-0", price: 2, amountUsd: 5 }),
      swap({ block: 90, id: "90-0", price: 3, amountUsd: 5 }),
    ]);

    const stats = await repos.pairHourly.rolling24h(HOUR);
    const row = stats.get(PAIR_A.toLowerCase());
    expect(row!.priceOpen).toBe(3); // block 90 — true chain open
    expect(row!.priceClose).toBe(12); // block 201 — replay did NOT rewrite it
    expect(row!.volumeUsd).toBe(30);
    expect(row!.txCount).toBe(4);
  });
});
