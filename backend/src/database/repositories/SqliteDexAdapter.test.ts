import { describe, expect, it } from "vitest";

import { makeEnv } from "../../test/kit";
import type { Swap } from "../../types";

/**
 * Contract tests over the real SQLite backend (in-memory, through the same
 * async adapter production uses) for the two pieces gap replay leans on:
 *
 *  - `swaps.insertMany` must report exactly the ids that were genuinely
 *    inserted — that report is what keeps a replayed range from double-counting
 *    volume into the additive rollups (SwapIndexer feeds them only these);
 *  - `ingestGaps` must key rows by (from_block, to_block), collapse duplicate
 *    records, and persist `advance` re-keying so restarts resume mid-gap.
 */

function swap(id: string): Swap {
  const [block, logIndex] = id.split("-").map(Number);
  return {
    id,
    pair: "0xpool000000000000000000000000000000000000",
    block,
    ts: 1_700_000_000 + block,
    txHash: `0xtx${id}`,
    logIndex,
    sender: "0xsend000000000000000000000000000000000000",
    recipient: "0xrecv000000000000000000000000000000000000",
    amount0In: "1",
    amount1In: "0",
    amount0Out: "0",
    amount1Out: "2",
    price: 1,
    priceUsd: 1,
    amountNative: 1,
    amountUsd: 1,
  };
}

describe("swaps.insertMany new-row reporting (SQLite)", () => {
  it("returns only the ids the PK did not already hold", async () => {
    const { repos } = makeEnv();

    expect(await repos.swaps.insertMany([swap("1-0"), swap("1-1")])).toEqual(["1-0", "1-1"]);
    // Re-sending 1-1 (a replayed range overlapping live data) reports only 1-2.
    expect(await repos.swaps.insertMany([swap("1-1"), swap("1-2")])).toEqual(["1-2"]);
    expect(await repos.swaps.count()).toBe(3);
  });

  it("returns an empty report for an empty batch", async () => {
    const { repos } = makeEnv();
    expect(await repos.swaps.insertMany([])).toEqual([]);
  });
});

describe("ingestGaps (SQLite)", () => {
  it("round-trips a recorded gap, lowest range first", async () => {
    const { repos } = makeEnv();
    await repos.ingestGaps.record({ fromBlock: 2_000, toBlock: 2_500, createdTs: 100 });
    await repos.ingestGaps.record({ fromBlock: 900, toBlock: 1_100, createdTs: 200 });

    expect(await repos.ingestGaps.list()).toEqual([
      { fromBlock: 900, toBlock: 1_100, createdTs: 200 },
      { fromBlock: 2_000, toBlock: 2_500, createdTs: 100 },
    ]);
    expect(await repos.ingestGaps.count()).toBe(2);
  });

  it("collapses a duplicate record of the same range (crash-replay path)", async () => {
    const { repos } = makeEnv();
    await repos.ingestGaps.record({ fromBlock: 100, toBlock: 200, createdTs: 1 });
    await repos.ingestGaps.record({ fromBlock: 100, toBlock: 200, createdTs: 2 });

    expect(await repos.ingestGaps.count()).toBe(1);
    // First write wins — created_ts stays at the original skip time.
    expect((await repos.ingestGaps.list())[0].createdTs).toBe(1);
  });

  it("advance re-keys the row so later calls address the moved bound", async () => {
    const { repos } = makeEnv();
    await repos.ingestGaps.record({ fromBlock: 100, toBlock: 400, createdTs: 1 });

    await repos.ingestGaps.advance(100, 400, 200);
    expect(await repos.ingestGaps.list()).toEqual([{ fromBlock: 200, toBlock: 400, createdTs: 1 }]);

    // The old key no longer matches anything…
    await repos.ingestGaps.delete(100, 400);
    expect(await repos.ingestGaps.count()).toBe(1);
    // …and the new one removes the drained gap.
    await repos.ingestGaps.delete(200, 400);
    expect(await repos.ingestGaps.count()).toBe(0);
  });
});
