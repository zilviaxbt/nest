import { describe, expect, it } from "vitest";

import type { TxReceiptData } from "../../database/repositories/explorer";
import type { RpcReceipt, StoredTransaction } from "../../types";
import { makeEnv } from "../../test/kit";
import { ReceiptEnricher } from "./ReceiptEnricher";

function tx(hash: string, blockNumber: number, index: number): StoredTransaction {
  return {
    hash,
    blockNumber,
    blockHash: "0xblock",
    ts: 1_700_000_000,
    txIndex: index,
    from: "0x1111111111111111111111111111111111111111",
    to: "0x2222222222222222222222222222222222222222",
    createdContract: null,
    nonce: index,
    value: "0",
    gas: "60000",
    gasPrice: "10",
    maxFee: null,
    maxPriorityFee: null,
    txType: 0,
    input: "0x",
    methodSelector: null,
    methodName: null,
    // Receipt-derived fields left null, exactly as the fast ingest path writes them.
    status: null,
    gasUsed: null,
    effectiveGasPrice: null,
    fee: null,
    logCount: 0,
    tokenTransferCount: 0,
    category: "TRANSFER",
    error: null,
  };
}

function receipt(hash: string, status: number, gasUsed: bigint, price: bigint): RpcReceipt {
  return { hash, status, gasUsed, effectiveGasPrice: price, contractAddress: null, logs: [] };
}

describe("ReceiptEnricher", () => {
  it("backfills gas/fee/status newest-first and is idempotent", async () => {
    const env = makeEnv();
    const txns = env.explorer.transactions;
    await txns.upsertMany([tx("0xa1", 100, 0), tx("0xa2", 100, 1), tx("0xb1", 99, 0)]);

    expect(await txns.countMissingReceipts()).toBe(3);
    // Newest block first.
    expect(await txns.blocksMissingReceipts(10)).toEqual([100, 99]);

    const receiptsByBlock: Record<number, RpcReceipt[]> = {
      100: [receipt("0xa1", 1, 21000n, 10n), receipt("0xa2", 0, 50000n, 12n)],
      99: [receipt("0xb1", 1, 30000n, 7n)],
    };
    const client = {
      getBlockNumber: async () => 0,
      getLogs: async () => [],
      getBlockTimestamp: async () => 0,
      call: async () => "0x",
      getBalance: async () => 0n,
      getNetwork: async () => ({ chainId: 4663, name: "robinhood" }),
      getBlockReceipts: async (n: number) => receiptsByBlock[n] ?? null,
    };

    const enricher = new ReceiptEnricher(
      client,
      env.explorer,
      { intervalMs: 1, idleIntervalMs: 1, batchBlocks: 1, concurrency: 2, activateLagBlocks: 0, deactivateLagBlocks: 0, defaultEnabled: true },
      env.logger,
    );

    // Pass 1 handles the newest block (100) only, given batchBlocks = 1.
    const first = await enricher.runOnce();
    expect(first).toBe(2);
    expect(await txns.blocksMissingReceipts(10)).toEqual([99]);

    // Pass 2 handles block 99.
    const second = await enricher.runOnce();
    expect(second).toBe(1);
    expect(await txns.countMissingReceipts()).toBe(0);

    // Values were written correctly, including fee = gasUsed * effectiveGasPrice.
    const a1 = (await txns.get("0xa1"))!;
    expect(a1.gasUsed).toBe("21000");
    expect(a1.effectiveGasPrice).toBe("10");
    expect(a1.fee).toBe((21000n * 10n).toString());
    expect(a1.status).toBe(1);
    const a2 = (await txns.get("0xa2"))!;
    expect(a2.status).toBe(0);
    expect(a2.fee).toBe((50000n * 12n).toString());

    // Idempotent: nothing left to do.
    const third = await enricher.runOnce();
    expect(third).toBe(0);
  });

  it("falls back to per-tx receipts when getBlockReceipts is unavailable", async () => {
    const env = makeEnv();
    const txns = env.explorer.transactions;
    await txns.upsertMany([tx("0xc1", 200, 0)]);

    const perTx: Record<string, RpcReceipt> = { "0xc1": receipt("0xc1", 1, 12345n, 3n) };
    const client = {
      getBlockNumber: async () => 0,
      getLogs: async () => [],
      getBlockTimestamp: async () => 0,
      call: async () => "0x",
      getBalance: async () => 0n,
      getNetwork: async () => ({ chainId: 4663, name: "robinhood" }),
      getTransactionReceipt: async (h: string) => perTx[h.toLowerCase()] ?? null,
    };

    const enricher = new ReceiptEnricher(
      client,
      env.explorer,
      { intervalMs: 1, idleIntervalMs: 1, batchBlocks: 4, concurrency: 2, activateLagBlocks: 0, deactivateLagBlocks: 0, defaultEnabled: true },
      env.logger,
    );

    const n = await enricher.runOnce();
    expect(n).toBe(1);
    expect((await txns.get("0xc1"))!.fee).toBe((12345n * 3n).toString());
    expect(await txns.countMissingReceipts()).toBe(0);
  });
});

describe("ReceiptEnricher receipt rows carry their block (Plan A PR-1)", () => {
  const baseClient = {
    getBlockNumber: async () => 0,
    getLogs: async () => [],
    getBlockTimestamp: async () => 0,
    call: async () => "0x",
    getBalance: async () => 0n,
    getNetwork: async () => ({ chainId: 4663, name: "robinhood" }),
  };
  const config = {
    intervalMs: 1, idleIntervalMs: 1, batchBlocks: 4, concurrency: 2,
    activateLagBlocks: 0, deactivateLagBlocks: 0, defaultEnabled: true,
  };

  /** Capture what runOnce hands setReceiptData, still applying it. */
  function capture(env: ReturnType<typeof makeEnv>) {
    const batches: TxReceiptData[][] = [];
    const apply = env.explorer.transactions.setReceiptData.bind(env.explorer.transactions);
    env.explorer.transactions.setReceiptData = async (rows) => {
      batches.push(rows);
      return apply(rows);
    };
    return batches;
  }

  it("tags each row with the block whose receipts it came from, the key Postgres updates through", async () => {
    const env = makeEnv();
    await env.explorer.transactions.upsertMany([tx("0xa1", 100, 0), tx("0xa2", 100, 1), tx("0xb1", 99, 0)]);
    const batches = capture(env);
    const byBlock: Record<number, RpcReceipt[]> = {
      100: [receipt("0xA1", 1, 21000n, 10n), receipt("0xa2", 0, 50000n, 12n)],
      99: [receipt("0xb1", 1, 30000n, 7n)],
    };
    const enricher = new ReceiptEnricher(
      { ...baseClient, getBlockReceipts: async (n: number) => byBlock[n] ?? null },
      env.explorer,
      config,
      env.logger,
    );

    expect(await enricher.runOnce()).toBe(3);
    expect(batches).toHaveLength(1);
    expect(batches[0].map((r) => [r.hash, r.blockNumber])).toEqual([
      ["0xa1", 100],
      ["0xa2", 100],
      ["0xb1", 99],
    ]);
  });

  it("uses the stored block on the per-transaction fallback too", async () => {
    const env = makeEnv();
    await env.explorer.transactions.upsertMany([tx("0xc1", 200, 0)]);
    const batches = capture(env);
    const enricher = new ReceiptEnricher(
      { ...baseClient, getTransactionReceipt: async (h: string) => (h === "0xc1" ? receipt("0xc1", 1, 5n, 2n) : null) },
      env.explorer,
      config,
      env.logger,
    );

    expect(await enricher.runOnce()).toBe(1);
    expect(batches[0].map((r) => [r.hash, r.blockNumber])).toEqual([["0xc1", 200]]);
  });
});
