import { describe, expect, it } from "vitest";

import type { PairHourlyDelta } from "../interfaces";
import { makeEnv } from "../test/kit";
import type { Swap } from "../types";
import { VolumeRollupService } from "./VolumeRollupService";

/**
 * Regression cover for the batched hourly fold — same ordering hazard as the
 * candle fold (see CandleRollupService.test.ts): batches arrive in COMPLETION
 * order, so priceOpen/priceClose must come from explicit (block, logIndex)
 * comparisons, and tx_count must advance by the folded swap count rather than
 * by one per repository round trip.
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

  it("prefers native-terms price and falls back to priceUsd, like touch did", async () => {
    const { calls, service } = capture();
    await service.applyMany([swap({ price: null, priceUsd: 7 })]);
    expect(calls[0][0].priceClose).toBe(7);
  });

  it("still counts volume and tx for swaps with no price at all", async () => {
    const { calls, service } = capture();
    await service.applyMany([swap({ price: null, priceUsd: null, amountUsd: 42 })]);
    const d = calls[0][0];
    expect(d.txCount).toBe(1);
    expect(d.volumeUsd).toBe(42);
    expect(d.priceOpen).toBeNull();
  });

  it("makes no call for an empty batch", async () => {
    const { calls, service } = capture();
    await service.applyMany([]);
    expect(calls).toHaveLength(0);
  });
});

describe("VolumeRollupService against the SQLite backend", () => {
  it("accumulates tx_count and volumes across flushes, keeping the first open", async () => {
    const { repos } = makeEnv();
    const service = new VolumeRollupService(repos.pairHourly);

    await service.applyMany([swap({ block: 100, price: 4, amountUsd: 10, amountNative: 1 })]);
    // Chain-earlier swap in a later flush: volumes/count add, price_open stays.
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
    expect(row!.priceOpen).toBe(4); // fixed by the bucket-creating flush
    expect(row!.priceClose).toBe(9); // block 101 — chain-latest overall
  });
});
