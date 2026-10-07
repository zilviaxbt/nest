import { describe, expect, it } from "vitest";

import { makeEnv } from "../../../test/kit";
import { META_BALANCES_COVERED_FROM } from "./IExplorerRepositories";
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
    await explorer.logs.upsertMany([
      ...[10, 20, 30, 40, 50].map((ts) => storedLog(`0xold${ts}`, ts)),
      storedLog("0xnew", 500),
    ]);

    // Chunked drain: full chunk, then the remainder, then done.
    expect(await explorer.logs.pruneOlderThanChunk(100, 3)).toBe(3);
    expect(await explorer.logs.pruneOlderThanChunk(100, 3)).toBe(2);
    expect(await explorer.logs.pruneOlderThanChunk(100, 3)).toBe(0);
    // The in-window row survives.
    expect(await explorer.logs.byTx("0xnew")).toHaveLength(1);
  });
});

describe("tokenTransfers.pruneOlderThanChunk (SQLite)", () => {
  it("drops old transfer rows but never the balances they already fed", async () => {
    const { explorer } = makeEnv();
    await explorer.tokenTransfers.upsertMany([
      ...[10, 20, 30].map((ts) => storedTransfer(`0xold${ts}`, ts)),
      storedTransfer("0xnew", 500),
    ]);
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

describe("tokenTransfers balance-coverage gate (SQLite)", () => {
  it("inserts a below-watermark transfer for display but never re-applies its delta", async () => {
    // The pruned-then-re-ingested scenario: the pruner deleted the PK rows
    // below its cutoff, so this old transfer LOOKS new to INSERT OR IGNORE —
    // but its delta was absorbed at original ingest time and must not apply
    // twice (mirrors the Postgres path).
    const { explorer } = makeEnv();
    await explorer.tokenTransfers.upsertMany([storedTransfer("0xlive", 500)]);
    expect(await explorer.tokenTransfers.topHolders(TOKEN, 10)).toEqual([
      { address: TO, balance: "5" },
    ]);

    await explorer.meta.setNumber(META_BALANCES_COVERED_FROM, 100);
    await explorer.tokenTransfers.upsertMany([
      storedTransfer("0xreingested", 50), // below coverage — delta already absorbed once
      storedTransfer("0xnew", 600), // in coverage — applies normally
    ]);

    // Both rows exist for display...
    expect(await explorer.tokenTransfers.byTx("0xreingested")).toHaveLength(1);
    expect(await explorer.tokenTransfers.count()).toBe(3);
    // ...but only the in-coverage transfer moved the balance (5 + 5, not + 5 more).
    expect(await explorer.tokenTransfers.topHolders(TOKEN, 10)).toEqual([
      { address: TO, balance: "10" },
    ]);
  });

  it("applies deltas normally when the watermark was never written", async () => {
    const { explorer } = makeEnv();
    await explorer.tokenTransfers.upsertMany([storedTransfer("0xold", 50)]);
    expect(await explorer.tokenTransfers.topHolders(TOKEN, 10)).toEqual([
      { address: TO, balance: "5" },
    ]);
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
    await explorer.nativeTransfers.upsertMany([
      ...[10, 20, 30].map((ts) => storedNative(`0xold${ts}`, ts)),
      storedNative("0xnew", 500),
    ]);

    expect(await explorer.nativeTransfers.pruneOlderThanChunk(100, 2)).toBe(2);
    expect(await explorer.nativeTransfers.pruneOlderThanChunk(100, 2)).toBe(1);
    expect(await explorer.nativeTransfers.pruneOlderThanChunk(100, 2)).toBe(0);
    expect(await explorer.nativeTransfers.count()).toBe(1);
    expect(await explorer.nativeTransfers.byTx("0xnew")).toBeDefined();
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
    await explorer.tokenTransfers.upsertMany([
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
