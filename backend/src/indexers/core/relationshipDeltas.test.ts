import { describe, expect, it } from "vitest";

import { makeEnv } from "../../test/kit";
import type { RelTransferAgg, RelTxAgg } from "../../database/repositories/explorer";
import type { StoredTokenTransfer, StoredTransaction } from "../../types";
import { RelationshipAggregator } from "./RelationshipAggregator";
import { aggregateTransferRows, aggregateTxRows, RelationshipDeltaAccumulator } from "./relationshipDeltas";

/**
 * The Nest Maps edges of rows CoreIndexer does not store (Explorer Plan A
 * PR-2) must be the edges RelationshipAggregator would have read back from
 * those rows had they been stored. These pin the decoded-row aggregates to the
 * SQL aggregates over the same rows on SQLite, and the shared accumulator to
 * aggregateRange's output, double-precision native-value sum and Math.round
 * included.
 */

const A = "0x00000000000000000000000000000000000000aa";
const B = "0x00000000000000000000000000000000000000bb";
const C = "0x00000000000000000000000000000000000000cc";

function tx(over: Partial<StoredTransaction>): StoredTransaction {
  return {
    hash: "0x0",
    blockNumber: 1,
    blockHash: null,
    ts: 1,
    txIndex: 0,
    from: A,
    to: B,
    createdContract: null,
    nonce: null,
    value: "0",
    gas: null,
    gasPrice: null,
    maxFee: null,
    maxPriorityFee: null,
    txType: null,
    input: "0x",
    methodSelector: null,
    methodName: null,
    status: null,
    gasUsed: null,
    effectiveGasPrice: null,
    fee: null,
    logCount: 0,
    tokenTransferCount: 0,
    category: null,
    error: null,
    ...over,
  };
}

function transfer(over: Partial<StoredTokenTransfer>): StoredTokenTransfer {
  return {
    chainId: 0,
    txHash: "0x0",
    logIndex: 0,
    blockNumber: 1,
    ts: 1,
    token: C,
    from: A,
    to: B,
    amount: "1",
    decimals: null,
    symbol: null,
    name: null,
    isMint: 0,
    isBurn: 0,
    ...over,
  };
}

// Statuses 1 / 0 / null, a contract call, a contract creation (no `to`), a
// self-send, and native values a double holds only approximately: 10^18 + 1
// rounds to 10^18 in both the SQL CAST and Number(), so both sums lose the 1s.
const TXS: StoredTransaction[] = [
  tx({ hash: "0x01", blockNumber: 10, ts: 100, txIndex: 0, status: 1, value: "1000000000000000001" }),
  tx({ hash: "0x02", blockNumber: 10, ts: 100, txIndex: 1, status: 0, input: "0xa9059cbb", value: "5" }),
  tx({ hash: "0x03", blockNumber: 11, ts: 101, txIndex: 0, status: null, value: "1000000000000000001" }),
  tx({ hash: "0x04", blockNumber: 11, ts: 101, txIndex: 1, from: B, to: A, status: 1, value: "1152921504606846976" }),
  tx({ hash: "0x05", blockNumber: 12, ts: 103, txIndex: 0, to: null, createdContract: C, input: "0x60806040" }),
  tx({ hash: "0x06", blockNumber: 12, ts: 103, txIndex: 1, from: C, to: C, status: 1, value: "7" }),
  // 2^53 + 1 then 1: the double sum rounds 2^53 + 1 down to 2^53 and stays
  // there (ties to even); an exact sum would give 2^53 + 2. Pins the double sum.
  tx({ hash: "0x07", blockNumber: 12, ts: 103, txIndex: 2, from: C, to: A, status: 1, value: "9007199254740993" }),
  tx({ hash: "0x08", blockNumber: 12, ts: 103, txIndex: 3, from: C, to: A, status: 1, value: "1" }),
];
const TRANSFERS: StoredTokenTransfer[] = [
  transfer({ txHash: "0x01", logIndex: 0, blockNumber: 10, ts: 100 }),
  transfer({ txHash: "0x01", logIndex: 1, blockNumber: 10, ts: 100, from: B, to: C }),
  transfer({ txHash: "0x03", logIndex: 0, blockNumber: 11, ts: 101 }),
  transfer({ txHash: "0x06", logIndex: 0, blockNumber: 12, ts: 103, from: C, to: C }), // self: excluded
];

const byPair = <T extends { src: string; dst: string }>(rows: T[]) =>
  [...rows].sort((x, y) => `${x.src}|${x.dst}`.localeCompare(`${y.src}|${y.dst}`));
const numericTx = (r: RelTxAgg) => ({ ...r, tx: Number(r.tx), success: Number(r.success), fail: Number(r.fail), calls: Number(r.calls), nativeVal: r.nativeVal === null ? null : Number(r.nativeVal), firstTs: Number(r.firstTs), lastTs: Number(r.lastTs) });
const numericTt = (r: RelTransferAgg) => ({ ...r, tt: Number(r.tt), firstTs: Number(r.firstTs), lastTs: Number(r.lastTs) });

async function stored() {
  const env = makeEnv();
  await env.explorer.transactions.upsertMany(TXS);
  await env.explorer.tokenTransfers.insertMany(TRANSFERS);
  return env;
}

describe("aggregateTxRows / aggregateTransferRows", () => {
  it("equal aggregateTxRange / aggregateTransferRange over the same rows stored on SQLite", async () => {
    const env = await stored();
    const sqlTx = (await env.explorer.relationships.aggregateTxRange(10, 12)).map(numericTx);
    const sqlTt = (await env.explorer.relationships.aggregateTransferRange(10, 12)).map(numericTt);

    expect(byPair(aggregateTxRows(TXS))).toEqual(byPair(sqlTx));
    expect(byPair(aggregateTransferRows(TRANSFERS))).toEqual(byPair(sqlTt));
    // Spot-check the rules the SQL encodes: success/fail by status 1/0 (null
    // is neither), calls where input is not 0x, no `to` skipped, self-sends
    // kept for transactions but not for transfers.
    const ab = aggregateTxRows(TXS).find((r) => r.src === A && r.dst === B)!;
    expect(ab).toMatchObject({ tx: 3, success: 1, fail: 1, calls: 1, firstTs: 100, lastTs: 101 });
    expect(ab.nativeVal).toBe(Number("1000000000000000001") * 2 + 5);
    expect(aggregateTxRows(TXS).some((r) => r.src === C && r.dst === C)).toBe(true);
    expect(aggregateTransferRows(TRANSFERS).some((r) => r.src === C && r.dst === C)).toBe(false);
  });

  it("count a row once per table key, the way the stored table would hold it", () => {
    // Transactions: one row per hash, the later copy winning (the upsert's
    // fold). Transfers: one row per (tx_hash, log_index), the first copy
    // winning (insert-if-absent).
    const txs = aggregateTxRows([tx({ hash: "0xd", to: B, value: "1" }), tx({ hash: "0xd", to: C, value: "2" })]);
    expect(txs).toEqual([{ src: A, dst: C, tx: 1, success: 0, fail: 0, nativeVal: 2, calls: 0, firstTs: 1, lastTs: 1 }]);
    const tts = aggregateTransferRows([transfer({ txHash: "0xe", to: B }), transfer({ txHash: "0xe", to: C })]);
    expect(tts).toEqual([{ src: A, dst: B, tt: 1, firstTs: 1, lastTs: 1 }]);
  });
});

describe("RelationshipDeltaAccumulator", () => {
  it("applied to the decoded rows gives exactly the address_relationships aggregateRange builds from them stored", async () => {
    const viaSql = await stored();
    const aggregator = new RelationshipAggregator(viaSql.explorer, { getBlockNumber: async () => 0 } as never, { intervalMs: 1, chunkBlocks: 10 }, viaSql.logger);
    await aggregator.aggregateRange(10, 12);

    const inline = makeEnv();
    const acc = new RelationshipDeltaAccumulator();
    acc.addTxAggs(aggregateTxRows(TXS));
    acc.addTransferAggs(aggregateTransferRows(TRANSFERS));
    await inline.explorer.relationships.applyDeltas(acc.toArray());

    const table = (env: ReturnType<typeof makeEnv>) =>
      env.db.db.prepare(`SELECT * FROM address_relationships ORDER BY src, dst`).all();
    expect(table(inline)).toEqual(table(viaSql));
    expect(table(inline)).toHaveLength(5); // A→B, B→A, B→C (transfer only), C→A and C→C (tx only)
    const ca = (table(inline) as Array<{ src: string; dst: string; native_value: string }>).find((r) => r.src === C && r.dst === A)!;
    expect(ca.native_value).toBe("9007199254740992");
    // Native value: BigInt(Math.round(double sum)). 10^18 + 1 twice plus 5 is
    // 2·10^18 + 7 exactly, but a double near 2·10^18 is spaced 256 apart, so
    // both paths store 2·10^18: the same precision loss the sweep has today.
    const ab = (table(inline) as Array<{ src: string; dst: string; native_value: string }>).find((r) => r.src === A && r.dst === B)!;
    expect(ab.native_value).toBe("2000000000000000000");
  });

  it("skips aggregate rows without a destination, as aggregateRange does", () => {
    const acc = new RelationshipDeltaAccumulator();
    acc.addTxAggs([{ src: A, dst: "", tx: 1, success: 0, fail: 0, nativeVal: 0, calls: 0, firstTs: 1, lastTs: 1 }]);
    acc.addTransferAggs([{ src: A, dst: "", tt: 1, firstTs: 1, lastTs: 1 }]);
    expect(acc.size).toBe(0);
  });
});
