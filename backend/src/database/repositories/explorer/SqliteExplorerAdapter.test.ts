import { describe, expect, it } from "vitest";

import { makeEnv } from "../../../test/kit";
import { BalanceDeltaAccumulator, type BalanceDelta } from "./balanceDeltas";
import { META_EXPLORER_DELTA_FLOOR_BLOCK } from "./IExplorerRepositories";
import { TransactionRepository } from "./TransactionRepository";
import type {
  StoredLog,
  StoredNativeTransfer,
  StoredTokenTransfer,
  StoredTransaction,
} from "../../../types";

/**
 * Contract tests over the real SQLite backend (in-memory, through the same
 * async adapter production uses) for the ExplorerPruner's bounded deletes:
 * every pruneOlderThanChunk must delete at most `limit` rows per call, only
 * rows strictly older than the cutoff, and leave the incrementally-maintained
 * token_balances untouched when transfer history goes.
 */

const TOKEN = "0x7000000000000000000000000000000000000000";
const FROM = "0xf000000000000000000000000000000000000000";
const TO = "0xa000000000000000000000000000000000000000";

function storedLog(txHash: string, ts: number): StoredLog {
  return {
    txHash,
    logIndex: 0,
    blockNumber: ts,
    ts,
    address: TOKEN,
    topic0: null,
    topic1: null,
    topic2: null,
    topic3: null,
    data: "0x",
    eventName: null,
    decoded: null,
    decoder: null,
  };
}

function storedTransfer(txHash: string, ts: number): StoredTokenTransfer {
  return {
    chainId: 0,
    txHash,
    logIndex: 0,
    blockNumber: ts,
    ts,
    token: TOKEN,
    from: FROM,
    to: TO,
    amount: "5",
    decimals: null,
    symbol: null,
    name: null,
    isMint: 0,
    isBurn: 0,
  };
}

/** The deltas CoreIndexer would apply for these transfers (all novel). */
function deltasOf(rows: StoredTokenTransfer[]): BalanceDelta[] {
  const acc = new BalanceDeltaAccumulator();
  for (const r of rows) acc.addTransfer(r);
  return acc.toSortedArray();
}

function storedNative(txHash: string, ts: number): StoredNativeTransfer {
  return { txHash, blockNumber: ts, ts, from: FROM, to: TO, value: "1", isInternal: 0 };
}

function storedTx(hash: string, ts: number): StoredTransaction {
  return {
    hash,
    blockNumber: ts,
    blockHash: null,
    ts,
    txIndex: 0,
    from: FROM,
    to: TO,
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
    status: 1,
    gasUsed: null,
    effectiveGasPrice: null,
    fee: null,
    logCount: 0,
    tokenTransferCount: 0,
    category: null,
    error: null,
  };
}

describe("logs.pruneOlderThanChunk (SQLite)", () => {
  it("deletes at most `limit` old rows per call and drains to a short chunk", async () => {
    const { explorer } = makeEnv();
    await explorer.logs.insertMany([
      ...[10, 20, 30, 40, 50].map((ts) => storedLog(`0xold${ts}`, ts)),
      storedLog("0xnew", 500),
    ]);

    // Chunked drain: full chunk, then the remainder, then done.
    expect(await explorer.logs.pruneOlderThanChunk(100, 3)).toBe(3);
    expect(await explorer.logs.pruneOlderThanChunk(100, 3)).toBe(2);
    expect(await explorer.logs.pruneOlderThanChunk(100, 3)).toBe(0);
    // The in-window row survives.
    expect(await explorer.logs.byTx("0xnew", 500)).toHaveLength(1);
  });
});

describe("tokenTransfers.pruneOlderThanChunk (SQLite)", () => {
  it("drops old transfer rows but never the balances they already fed", async () => {
    const { explorer } = makeEnv();
    const rows = [...[10, 20, 30].map((ts) => storedTransfer(`0xold${ts}`, ts)), storedTransfer("0xnew", 500)];
    await explorer.tokenTransfers.insertMany(rows);
    await explorer.tokenTransfers.applyBalanceDeltas(deltasOf(rows));
    // 4 transfers of 5 each landed on TO's incrementally-maintained balance.
    expect(await explorer.tokenTransfers.topHolders(TOKEN, 10)).toEqual([
      { address: TO, balance: "20" },
    ]);

    expect(await explorer.tokenTransfers.pruneOlderThanChunk(100, 10)).toBe(3);
    expect(await explorer.tokenTransfers.count()).toBe(1);
    // Pruning HISTORY moved no balance — the delta was applied at insert time.
    expect(await explorer.tokenTransfers.topHolders(TOKEN, 10)).toEqual([
      { address: TO, balance: "20" },
    ]);
  });
});

describe("tokenTransfers rows, balance deltas and the delta floor (SQLite twin, Plan A PR-0)", () => {
  it("insertMany stores rows once per (tx_hash, log_index) and never touches balances", async () => {
    // Mirrors the Postgres writer: which transfers feed balances is decided by
    // CoreIndexer from block novelty, so an insert alone moves nothing — not
    // even with no balances:covered_from watermark, where the old path applied.
    const { explorer } = makeEnv();
    await explorer.tokenTransfers.insertMany([storedTransfer("0xa", 500), storedTransfer("0xa", 500)]);
    await explorer.tokenTransfers.insertMany([storedTransfer("0xa", 500), storedTransfer("0xb", 50)]);

    expect(await explorer.tokenTransfers.count()).toBe(2);
    expect(await explorer.tokenTransfers.topHolders(TOKEN, 10)).toEqual([]);
    expect(await explorer.tokenTransfers.walletTokens(TO, 10)).toEqual([]);
  });

  it("applyBalanceDeltas merges per (token, address) and is purely additive", async () => {
    const { explorer } = makeEnv();
    const deltas = [
      { token: TOKEN, address: TO, delta: 5n },
      { token: TOKEN, address: FROM, delta: -5n },
      { token: TOKEN, address: TO, delta: 2n }, // same key as the first: merged
    ];
    await explorer.tokenTransfers.applyBalanceDeltas(deltas);
    expect(await explorer.tokenTransfers.topHolders(TOKEN, 10)).toEqual([{ address: TO, balance: "7" }]);
    // Exactly-once is the caller's job: a second call adds again.
    await explorer.tokenTransfers.applyBalanceDeltas(deltas);
    expect(await explorer.tokenTransfers.topHolders(TOKEN, 10)).toEqual([{ address: TO, balance: "14" }]);
  });

  it("seedDeltaFloor stores the first floor and never moves it", async () => {
    const { explorer } = makeEnv();
    expect(await explorer.tokenTransfers.seedDeltaFloor(76_520_462)).toEqual({ block: 76_520_462, seeded: true });
    expect(await explorer.tokenTransfers.seedDeltaFloor(77_000_000)).toEqual({ block: 76_520_462, seeded: false });
    expect(await explorer.meta.get(META_EXPLORER_DELTA_FLOOR_BLOCK)).toBe("76520462");
  });

  it("seedDeltaFloor refuses a non-block value and surfaces a corrupt stored floor", async () => {
    const { explorer } = makeEnv();
    await expect(explorer.tokenTransfers.seedDeltaFloor(-1)).rejects.toThrow(/refusing to seed/);
    expect(await explorer.meta.get(META_EXPLORER_DELTA_FLOOR_BLOCK)).toBeUndefined();
    await explorer.meta.set(META_EXPLORER_DELTA_FLOOR_BLOCK, "garbage");
    await expect(explorer.tokenTransfers.seedDeltaFloor(76_000_000)).rejects.toThrow(/not a block number/);
  });
});

describe("blocks.upsertMany novelty (SQLite)", () => {
  const sblock = (n: number) => ({
    number: n,
    hash: `0xb${n}`,
    parentHash: null,
    ts: n * 100,
    miner: null,
    gasUsed: "0",
    gasLimit: "0",
    baseFee: null,
    txCount: 0,
    nativeValue: "0",
    tokenTransferCount: 0,
    contractDeployments: 0,
    failedTxCount: 0,
    indexedAt: 0,
  });

  it("reports each block number as new exactly once across re-ingests", async () => {
    // The freshness signal the additive address_stats counters gate on: a
    // re-ingested block must never report as new again.
    const { explorer } = makeEnv();
    expect(await explorer.blocks.upsertMany([sblock(10), sblock(11)])).toEqual([10, 11]);
    expect(await explorer.blocks.upsertMany([sblock(10), sblock(12)])).toEqual([12]);
    // A full re-ingest reports nothing new but still refreshes the rows.
    expect(await explorer.blocks.upsertMany([sblock(10), sblock(11), sblock(12)])).toEqual([]);
    expect(await explorer.blocks.count()).toBe(3);
  });
});

describe("transaction() across async flows (SQLite)", () => {
  const block = (n: number) => ({
    number: n, hash: `0xb${n}`, parentHash: null, ts: n * 100, miner: null, gasUsed: "0", gasLimit: "0",
    baseFee: null, txCount: 0, nativeValue: "0", tokenTransferCount: 0, contractDeployments: 0,
    failedTxCount: 0, indexedAt: 0,
  });

  it("a second flow waits for the first one's COMMIT or ROLLBACK instead of joining it", async () => {
    // Two flows woken by one promise reach transaction() in the same microtask
    // drain. A joined second flow lost its writes to the first one's ROLLBACK
    // while it went on and resolved as if committed.
    const { explorer } = makeEnv();
    let wake!: () => void;
    const woken = new Promise<void>((resolve) => {
      wake = resolve;
    });
    const first = (async () => {
      await woken;
      return explorer.transaction(async (tx) => {
        await tx.blocks.upsertMany([block(1)]);
        throw new Error("first fails");
      });
    })();
    const second = (async () => {
      await woken;
      return explorer.transaction(async (tx) => {
        await tx.blocks.upsertMany([block(2)]);
        await tx.tokenTransfers.applyBalanceDeltas([{ token: TOKEN, address: TO, delta: 5n }]);
      });
    })();
    wake();
    const [a, b] = await Promise.allSettled([first, second]);

    expect([a.status, b.status]).toEqual(["rejected", "fulfilled"]);
    // The second committed on its own: its blocks row and its delta together.
    expect(await explorer.blocks.getByNumber(1)).toBeUndefined();
    expect(await explorer.blocks.getByNumber(2)).toBeDefined();
    expect(await explorer.tokenTransfers.topHolders(TOKEN, 10)).toEqual([{ address: TO, balance: "5" }]);
  });

  it("a call made from inside fn runs in the open transaction and shares its fate", async () => {
    const { explorer } = makeEnv();
    await expect(
      explorer.transaction(async (tx) => {
        await tx.blocks.upsertMany([block(1)]);
        // Through the handle fn was given and through the outer one: both are this flow.
        await tx.transaction(async (inner) => inner.blocks.upsertMany([block(2)]));
        await explorer.transaction(async (inner) => inner.blocks.upsertMany([block(3)]));
        throw new Error("outer fails");
      }),
    ).rejects.toThrow("outer fails");
    expect(await explorer.blocks.count()).toBe(0);

    await explorer.transaction(async (tx) => tx.transaction(async (inner) => inner.blocks.upsertMany([block(4)])));
    expect(await explorer.blocks.count()).toBe(1);
  });

  it("refuses to join a transaction opened outside the adapter on the shared connection", async () => {
    const { db, explorer } = makeEnv();
    db.db.exec("BEGIN"); // e.g. the DEX adapter's, on the same nest.db handle
    await expect(explorer.transaction(async (tx) => tx.blocks.upsertMany([block(1)]))).rejects.toThrow(
      /another transaction is open/,
    );
    db.db.exec("ROLLBACK");

    await explorer.transaction(async (tx) => tx.blocks.upsertMany([block(1)]));
    expect(await explorer.blocks.count()).toBe(1);
  });
});

describe("blocks.minNumberSince (SQLite)", () => {
  it("returns the first block at or after the ts cutoff, or null", async () => {
    const { explorer } = makeEnv();
    await explorer.blocks.upsertMany(
      [10, 20, 30].map((n) => ({
        number: n,
        hash: `0xb${n}`,
        parentHash: null,
        ts: n * 100,
        miner: null,
        gasUsed: "0",
        gasLimit: "0",
        baseFee: null,
        txCount: 0,
        nativeValue: "0",
        tokenTransferCount: 0,
        contractDeployments: 0,
        failedTxCount: 0,
        indexedAt: 0,
      })),
    );

    expect(await explorer.blocks.minNumberSince(1_500)).toBe(20);
    expect(await explorer.blocks.minNumberSince(2_000)).toBe(20); // ts == cutoff is covered
    expect(await explorer.blocks.minNumberSince(99_999)).toBeNull();
  });
});

describe("nativeTransfers.pruneOlderThanChunk (SQLite)", () => {
  it("deletes at most `limit` old rows per call, keeping in-window rows", async () => {
    const { explorer } = makeEnv();
    await explorer.nativeTransfers.insertMany([
      ...[10, 20, 30].map((ts) => storedNative(`0xold${ts}`, ts)),
      storedNative("0xnew", 500),
    ]);

    expect(await explorer.nativeTransfers.pruneOlderThanChunk(100, 2)).toBe(2);
    expect(await explorer.nativeTransfers.pruneOlderThanChunk(100, 2)).toBe(1);
    expect(await explorer.nativeTransfers.pruneOlderThanChunk(100, 2)).toBe(0);
    expect(await explorer.nativeTransfers.count()).toBe(1);
    expect(await explorer.nativeTransfers.byTx("0xnew", 500)).toBeDefined();
  });
});

describe("transactions.pruneOlderThanChunk (SQLite)", () => {
  it("respects the cutoff exactly: strictly-older rows go, the rest stay", async () => {
    const { explorer } = makeEnv();
    await explorer.transactions.upsertMany([
      storedTx("0xold", 99),
      storedTx("0xedge", 100), // ts == cutoff is INSIDE the window (ts < cutoff prunes)
      storedTx("0xnew", 500),
    ]);

    expect(await explorer.transactions.pruneOlderThanChunk(100, 10)).toBe(1);
    expect(await explorer.transactions.count()).toBe(2);
    expect(await explorer.transactions.get("0xold")).toBeUndefined();
    expect(await explorer.transactions.get("0xedge")).toBeDefined();
    expect(await explorer.transactions.get("0xnew")).toBeDefined();
  });
});

describe("SQLite twin of the Plan A PR-1 writer contracts", () => {
  it("logs and native transfers insertMany are insert-if-absent: the first copy of a key stays", async () => {
    // The Postgres side became a targetless DO NOTHING; the SQLite store was
    // always INSERT OR IGNORE on the same primary keys.
    const { explorer } = makeEnv();
    await explorer.logs.insertMany([storedLog("0xa", 10), { ...storedLog("0xa", 10), data: "0xdup" }]);
    await explorer.logs.insertMany([{ ...storedLog("0xa", 10), data: "0xlater" }, storedLog("0xb", 11)]);
    expect((await explorer.logs.byTx("0xa", 10)).map((l) => l.data)).toEqual(["0x"]);
    expect(await explorer.logs.byTx("0xb", 11)).toHaveLength(1);

    await explorer.nativeTransfers.insertMany([storedNative("0xn", 10), { ...storedNative("0xn", 10), value: "9" }]);
    await explorer.nativeTransfers.insertMany([{ ...storedNative("0xn", 10), value: "8" }]);
    expect((await explorer.nativeTransfers.byTx("0xn", 10))?.value).toBe("1");
    expect(await explorer.nativeTransfers.count()).toBe(1);
  });

  it("setReceiptData accepts the block number and keeps matching on hash alone", async () => {
    // Postgres keys the update on (block, hash) so a partitioned table is
    // touched one partition at a time; the SQLite store is never partitioned.
    const { explorer } = makeEnv();
    await explorer.transactions.upsertMany([{ ...storedTx("0xt", 50), status: null }]);
    await explorer.transactions.setReceiptData([
      { hash: "0xt", blockNumber: 51, status: 1, gasUsed: "21000", effectiveGasPrice: "2", fee: "42000" },
    ]);
    expect(await explorer.transactions.get("0xt")).toMatchObject({
      status: 1,
      gasUsed: "21000",
      effectiveGasPrice: "2",
      fee: "42000",
    });
    expect(await explorer.transactions.countMissingReceipts()).toBe(0);
  });
});

describe("SQLite twin of the Plan A PR-2 contracts (retention floors)", () => {
  it("keeps no floors: writers skip nothing, there is no state to publish, a write is a no-op", async () => {
    const { explorer } = makeEnv();
    const zeros = { logs: 0, token_transfers: 0, native_transfers: 0, transactions: 0 };
    expect(await explorer.retention.readForWrite()).toEqual({ floors: zeros, cutoffs: zeros });
    expect(await explorer.retention.readState()).toBeNull();
    await explorer.retention.writeRecord({ policy: { days: 7, txMult: 2 }, cutoffs: zeros, floors: { ...zeros, logs: 9 }, at: 1 });
    expect(await explorer.retention.readForWrite()).toEqual({ floors: zeros, cutoffs: zeros });
  });

  it("readers ignore the block hints and keep today's hash lookups and SQL", async () => {
    const { explorer } = makeEnv();
    await explorer.logs.insertMany([storedLog("0xh", 10)]);
    await explorer.nativeTransfers.insertMany([storedNative("0xh", 10)]);
    await explorer.transactions.upsertMany([storedTx("0xh", 10)]);
    // A hint that does not match the row's block still finds it: SQLite is keyed on the hash.
    expect(await explorer.logs.byTx("0xh", 999)).toHaveLength(1);
    expect(await explorer.nativeTransfers.byTx("0xh", 999)).toBeDefined();
    expect(await explorer.nftMarket.transactionsByHashes(["0xh"], 500, 600)).toHaveLength(1);
  });

  it("blocks.maxNumberBefore and tsAtOrBelow answer from the blocks table", async () => {
    const { explorer } = makeEnv();
    await explorer.blocks.upsertMany(
      [10, 11, 20].map((n) => ({
        number: n, hash: `0xb${n}`, parentHash: null, ts: n === 11 ? 1_000 : n * 100, miner: null, gasUsed: "0",
        gasLimit: "0", baseFee: null, txCount: 0, nativeValue: "0", tokenTransferCount: 0, contractDeployments: 0,
        failedTxCount: 0, indexedAt: 0,
      })),
    );
    // Blocks 10 and 11 share ts 1000: the highest number of the group wins.
    expect(await explorer.blocks.maxNumberBefore(1_001)).toBe(11);
    expect(await explorer.blocks.maxNumberBefore(1_000)).toBeNull();
    expect(await explorer.blocks.maxNumberBefore(99_999)).toBe(20);
    expect(await explorer.blocks.tsAtOrBelow(19)).toBe(1_000);
    expect(await explorer.blocks.tsAtOrBelow(9)).toBeNull();
  });
});

describe("same-block composite pagination (real SQLite adapter)", () => {
  it("the actual prepared transaction cursor keeps the composite index range seek", () => {
    const env = makeEnv();
    const repo = new TransactionRepository(env.db.db);
    const statement = (repo as unknown as { latestBeforeStmt: { source: string } }).latestBeforeStmt;
    const plan = env.db.db.prepare(`EXPLAIN QUERY PLAN ${statement.source}`).all(100, 4, 2) as Array<{ detail: string }>;
    expect(plan.some(row => row.detail.includes("SEARCH transactions USING INDEX idx_tx_block"))).toBe(true);
  });
  it("visits every transaction across same-block boundaries in latest and address directions", async () => {
    const { explorer } = makeEnv();
    const txs = Array.from({ length: 5 }, (_, txIndex) => ({ ...storedTx(`0xtx${txIndex}`, 100), txIndex,
      to: txIndex === 2 ? FROM : TO }));
    await explorer.transactions.upsertMany([...txs, storedTx("0xolder", 99)]);
    const walk = async (read: (block?: number, index?: number) => Promise<StoredTransaction[]>) => {
      const hashes: string[] = [];
      let block: number | undefined, index: number | undefined;
      for (let i = 0; i < 10; i++) {
        const page = await read(block, index);
        if (!page.length) break;
        hashes.push(...page.map(row => row.hash));
        const last = page[page.length - 1];
        block = last.blockNumber; index = last.txIndex;
      }
      return hashes;
    };
    const expected = ["0xtx4", "0xtx3", "0xtx2", "0xtx1", "0xtx0", "0xolder"];
    expect(await walk((b, i) => explorer.transactions.latest(2, b, i))).toEqual(expected);
    expect(await walk((b, i) => explorer.transactions.byAddress(FROM, "all", 2, b, i))).toEqual(expected);
    expect(await walk((b, i) => explorer.transactions.byAddress(FROM, "from", 2, b, i))).toEqual(expected);
    expect(await walk((b, i) => explorer.transactions.byAddress(TO, "to", 2, b, i))).toEqual(expected.filter(h => h !== "0xtx2"));
    expect((await explorer.transactions.latest(2, 100)).map(t => t.hash)).toEqual(["0xolder"]);
  });

  it("visits every address transfer and returns a self-transfer once", async () => {
    const { explorer } = makeEnv();
    await explorer.tokenTransfers.insertMany([
      ...Array.from({ length: 5 }, (_, logIndex) => ({ ...storedTransfer(`0xtr${logIndex}`, 100), logIndex,
        to: logIndex === 2 ? FROM : TO })), storedTransfer("0xolder", 99),
    ]);
    const hashes: string[] = [];
    let block: number | undefined, index: number | undefined;
    for (let i = 0; i < 10; i++) {
      const page = await explorer.tokenTransfers.byAddress(FROM, 2, block, index);
      if (!page.length) break;
      hashes.push(...page.map(t => t.txHash));
      const last = page[page.length - 1];
      block = last.blockNumber; index = last.logIndex;
    }
    expect(hashes).toEqual(["0xtr4", "0xtr3", "0xtr2", "0xtr1", "0xtr0", "0xolder"]);
    expect((await explorer.tokenTransfers.byAddress(FROM, 2, 100)).map(t => t.txHash)).toEqual(["0xolder"]);
  });
});
