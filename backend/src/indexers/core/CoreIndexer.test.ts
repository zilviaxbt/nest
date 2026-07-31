import { describe, expect, it } from "vitest";

import type { Log, RpcBlock, RpcReceipt } from "../../types";
import { fakeClient, makeEnv, topic, uint } from "../../test/kit";
import { CoreIndexer, META_EXPLORER_LAST_BLOCK } from "./CoreIndexer";
import { RelationshipAggregator } from "./RelationshipAggregator";
import { TRANSFER_TOPIC, ZERO_ADDRESS } from "./decode";

const WALLET_A = "0x1111111111111111111111111111111111111111";
const WALLET_B = "0x2222222222222222222222222222222222222222";
const TOKEN = "0x3333333333333333333333333333333333333333";
const NEW_CONTRACT = "0x4444444444444444444444444444444444444444";

function buildBlock(): { block: RpcBlock; receipts: Record<string, RpcReceipt> } {
  const block: RpcBlock = {
    number: 100,
    hash: "0xabc",
    parentHash: "0xdef",
    timestamp: 1_700_000_000,
    miner: "0x9999999999999999999999999999999999999999",
    gasUsed: 21000n,
    gasLimit: 30_000_000n,
    baseFeePerGas: 7n,
    transactions: [
      // 1) ERC-20 transfer + native value, A -> B
      {
        hash: "0xtx1",
        from: WALLET_A,
        to: TOKEN,
        value: 1_000_000_000_000_000_000n,
        nonce: 1,
        gasLimit: 60000n,
        gasPrice: 10n,
        maxFeePerGas: null,
        maxPriorityFeePerGas: null,
        type: 0,
        data: "0xa9059cbb", // transfer selector
        index: 0,
      },
      // 2) contract creation
      {
        hash: "0xtx2",
        from: WALLET_B,
        to: null,
        value: 0n,
        nonce: 2,
        gasLimit: 500000n,
        gasPrice: 10n,
        maxFeePerGas: null,
        maxPriorityFeePerGas: null,
        type: 0,
        data: "0x6080",
        index: 1,
      },
    ],
  };

  const receipts: Record<string, RpcReceipt> = {
    "0xtx1": {
      hash: "0xtx1",
      status: 1,
      gasUsed: 51000n,
      effectiveGasPrice: 10n,
      contractAddress: null,
      logs: [
        {
          address: TOKEN,
          topics: [TRANSFER_TOPIC, topic(WALLET_A), topic(WALLET_B)],
          data: uint(500n),
          index: 0,
        },
        // mint: from zero
        {
          address: TOKEN,
          topics: [TRANSFER_TOPIC, topic(ZERO_ADDRESS), topic(WALLET_A)],
          data: uint(1000n),
          index: 1,
        },
      ],
    },
    "0xtx2": {
      hash: "0xtx2",
      status: 1,
      gasUsed: 400000n,
      effectiveGasPrice: 10n,
      contractAddress: NEW_CONTRACT,
      logs: [],
    },
  };

  return { block, receipts };
}

function makeIndexer() {
  const env = makeEnv();
  const { block, receipts } = buildBlock();
  const client = fakeClient({ head: 105, blocks: { 100: block }, receipts });
  const indexer = new CoreIndexer(
    client,
    env.explorer,
    env.repos.tokens,
    {
      chainId: 4663,
      confirmations: 2,
      pollIntervalMs: 1000,
      maxBlocksPerTick: 4,
      backfillBlocks: 10,
      historyBackfillBlocks: 0,
      receiptConcurrency: 2,
      blockConcurrency: 2,
      maxLagBlocks: 0,
      resolveBytecode: false,
    },
    env.logger,
  );
  return { env, indexer, block, receipts };
}

describe("CoreIndexer.decodeBlock", () => {
  it("decodes ERC-20 transfers, native transfers and contract creations", async () => {
    const { indexer, block, receipts } = makeIndexer();
    const map = new Map(Object.entries(receipts).map(([k, v]) => [k, v]));
    const decoded = await indexer.decodeBlock(block, map);

    expect(decoded.block.number).toBe(100);
    expect(decoded.block.txCount).toBe(2);
    expect(decoded.transactions).toHaveLength(2);
    expect(decoded.tokenTransfers).toHaveLength(2);
    expect(decoded.nativeTransfers).toHaveLength(1);
    expect(decoded.contractCreations).toHaveLength(1);

    // Method name resolved from real selector.
    expect(decoded.transactions[0].methodName).toBe("transfer");
    // Mint flagged.
    const mint = decoded.tokenTransfers.find((t) => t.from === ZERO_ADDRESS);
    expect(mint?.isMint).toBe(1);
    // Contract creation captured with creator.
    expect(decoded.contractCreations[0].address).toBe(NEW_CONTRACT);
    expect(decoded.contractCreations[0].creator).toBe(WALLET_B);
    // Raw logs always retained.
    expect(decoded.logs).toHaveLength(2);
    // Block aggregate token transfer count.
    expect(decoded.block.tokenTransferCount).toBe(2);
    expect(decoded.block.contractDeployments).toBe(1);
  });
});

describe("CoreIndexer.ingestBlock", () => {
  it("persists and is idempotent when re-ingesting", async () => {
    const { env, indexer } = makeIndexer();
    await indexer.ingestBlock(100);
    await indexer.ingestBlock(100); // re-run must not duplicate

    expect(await env.explorer.blocks.count()).toBe(1);
    expect(await env.explorer.transactions.count()).toBe(2);
    expect(await env.explorer.tokenTransfers.byTx("0xtx1")).toHaveLength(2);
    expect((await env.explorer.contractCreations.get(NEW_CONTRACT))?.creator).toBe(WALLET_B);

    const holders = await env.explorer.tokenTransfers.topHolders(TOKEN, 10);
    // WALLET_A minted 1000, sent 500 -> 500; WALLET_B received 500.
    const a = holders.find((h) => h.address === WALLET_A);
    const b = holders.find((h) => h.address === WALLET_B);
    expect(a?.balance).toBe("500");
    expect(b?.balance).toBe("500");
  });
});

describe("CoreIndexer receipts source", () => {
  it("uses eth_getBlockReceipts when available (no per-tx fallback)", async () => {
    const env = makeEnv();
    const { block, receipts } = buildBlock();
    const list = Object.values(receipts);
    const base = fakeClient({ head: 105, blocks: { 100: block } });
    // Per-tx path returns nothing; only the block-receipts path can populate data.
    const client = {
      ...base,
      getTransactionReceipt: async () => null,
      getBlockReceipts: async (n: number) => (n === 100 ? list : null),
    };
    const indexer = new CoreIndexer(
      client,
      env.explorer,
      env.repos.tokens,
      {
        chainId: 4663,
        confirmations: 2,
        pollIntervalMs: 1000,
        maxBlocksPerTick: 4,
        backfillBlocks: 10,
        historyBackfillBlocks: 0,
        receiptConcurrency: 2,
        blockConcurrency: 2,
        maxLagBlocks: 0,
        resolveBytecode: false,
      },
      env.logger,
    );

    await indexer.ingestBlock(100);

    expect(await env.explorer.transactions.count()).toBe(2);
    // Transfers only exist if receipt logs were read via eth_getBlockReceipts.
    expect(await env.explorer.tokenTransfers.byTx("0xtx1")).toHaveLength(2);
    expect((await env.explorer.contractCreations.get(NEW_CONTRACT))?.creator).toBe(WALLET_B);
  });
});

/** Private-method seam: the live/history loops drive prepareWindow → commitWindow. */
interface WindowSeam {
  running: boolean;
  prepareWindow(
    from: number,
    to: number,
    opts: { advanceLiveWatermark: boolean },
  ): Promise<unknown>;
  commitWindow(prepared: unknown): Promise<{ from: number; to: number; count: number }>;
}

describe("CoreIndexer live receipts (EXPLORER_LIVE_RECEIPTS)", () => {
  const windowConfig = (liveReceipts: boolean) => ({
    chainId: 4663,
    confirmations: 2,
    pollIntervalMs: 1000,
    maxBlocksPerTick: 4,
    backfillBlocks: 10,
    historyBackfillBlocks: 0,
    receiptConcurrency: 2,
    blockConcurrency: 2,
    maxLagBlocks: 0,
    resolveBytecode: false,
    liveReceipts,
  });

  /** The block's logs as a range-getLogs result (what the synthesized path reads). */
  function rangeLogs(receipts: Record<string, RpcReceipt>): Log[] {
    return Object.values(receipts).flatMap((r) =>
      r.logs.map(
        (l) =>
          ({
            address: l.address,
            topics: l.topics,
            data: l.data,
            index: l.index,
            transactionHash: r.hash,
            blockNumber: 100,
          }) as unknown as Log,
      ),
    );
  }

  it("routes prepareWindow to real per-block receipts and skips the range getLogs", async () => {
    const env = makeEnv();
    const { block, receipts } = buildBlock();
    const list = Object.values(receipts);
    let logCalls = 0;
    let receiptCalls = 0;
    const client = {
      ...fakeClient({ head: 105, blocks: { 100: block } }),
      getLogs: async () => {
        logCalls++;
        return [];
      },
      getBlockReceipts: async (n: number) => {
        receiptCalls++;
        return n === 100 ? list : null;
      },
    };
    const indexer = new CoreIndexer(client, env.explorer, env.repos.tokens, windowConfig(true), env.logger);
    const seam = indexer as unknown as WindowSeam;
    seam.running = true;

    const prepared = await seam.prepareWindow(100, 100, { advanceLiveWatermark: true });
    expect(prepared).not.toBeNull();
    const result = await seam.commitWindow(prepared);
    expect(result.count).toBe(1);

    expect(receiptCalls).toBe(1);
    // Receipts carry their own logs — the range getLogs must not be issued.
    expect(logCalls).toBe(0);
    // Receipt-only fields land at ingest instead of waiting on the enricher.
    const tx1 = await env.explorer.transactions.get("0xtx1");
    expect(tx1?.status).toBe(1);
    expect(tx1?.gasUsed).toBe("51000");
    expect(tx1?.fee).toBe("510000");
    expect(await env.explorer.tokenTransfers.byTx("0xtx1")).toHaveLength(2);
    expect(await env.explorer.meta.getNumber(META_EXPLORER_LAST_BLOCK)).toBe(100);
  });

  it("falls back to synthesized receipts for a block whose receipts fail", async () => {
    const env = makeEnv();
    const { block, receipts } = buildBlock();
    let logCalls = 0;
    const client = {
      ...fakeClient({ head: 105, blocks: { 100: block } }),
      getLogs: async () => {
        logCalls++;
        return rangeLogs(receipts);
      },
      // Receipts are down entirely: block-level throws, per-tx has nothing.
      getBlockReceipts: async () => {
        throw new Error("receipts unavailable");
      },
      getTransactionReceipt: async () => null,
    };
    const indexer = new CoreIndexer(client, env.explorer, env.repos.tokens, windowConfig(true), env.logger);
    const seam = indexer as unknown as WindowSeam;
    seam.running = true;

    const prepared = await seam.prepareWindow(100, 100, { advanceLiveWatermark: true });
    expect(prepared).not.toBeNull();
    await seam.commitWindow(prepared);

    // Degraded, not stalled: the window still lands via range logs...
    expect(logCalls).toBeGreaterThan(0);
    expect(await env.explorer.transactions.count()).toBe(2);
    expect(await env.explorer.tokenTransfers.byTx("0xtx1")).toHaveLength(2);
    expect(await env.explorer.meta.getNumber(META_EXPLORER_LAST_BLOCK)).toBe(100);
    // ...with receipt-only fields null (the enricher's job), like the fast path.
    const tx1 = await env.explorer.transactions.get("0xtx1");
    expect(tx1).toBeDefined();
    expect(tx1?.status ?? null).toBeNull();
    expect(tx1?.gasUsed ?? null).toBeNull();
  });

  it("never fetches receipts on the window path when the flag is off (default)", async () => {
    const env = makeEnv();
    const { block, receipts } = buildBlock();
    let receiptCalls = 0;
    const client = {
      ...fakeClient({ head: 105, blocks: { 100: block } }),
      getLogs: async () => rangeLogs(receipts),
      getBlockReceipts: async () => {
        receiptCalls++;
        return Object.values(receipts);
      },
      getTransactionReceipt: async () => {
        receiptCalls++;
        return null;
      },
    };
    const indexer = new CoreIndexer(client, env.explorer, env.repos.tokens, windowConfig(false), env.logger);
    const seam = indexer as unknown as WindowSeam;
    seam.running = true;

    const prepared = await seam.prepareWindow(100, 100, { advanceLiveWatermark: true });
    await seam.commitWindow(prepared);

    expect(receiptCalls).toBe(0);
    expect(await env.explorer.transactions.count()).toBe(2);
  });
});

describe("RelationshipAggregator", () => {
  it("builds directional counterparty aggregates from indexed data", async () => {
    const { env, indexer } = makeIndexer();
    await indexer.ingestBlock(100);
    await env.explorer.meta.setNumber(META_EXPLORER_LAST_BLOCK, 100);

    const agg = new RelationshipAggregator(
      env.explorer,
      { intervalMs: 1000, chunkBlocks: 500 },
      env.logger,
    );
    const processed = await agg.runOnce();
    expect(processed).toBeGreaterThan(0);

    // A -> TOKEN relationship exists (tx1 called the token contract).
    const outbound = await env.explorer.relationships.outbound(WALLET_A, 10);
    const toToken = outbound.find((r) => r.dst === TOKEN);
    expect(toToken).toBeDefined();
    expect(toToken!.txCount).toBe(1);
    expect(toToken!.contractCalls).toBeGreaterThan(0);
    // A -> B relationship exists (ERC-20 transfer A->B inside tx1).
    const toB = outbound.find((r) => r.dst === WALLET_B);
    expect(toB).toBeDefined();
    expect(toB!.tokenTransferCount).toBeGreaterThan(0);

    // Idempotency: re-running the same watermark range does nothing new.
    const again = await agg.runOnce();
    expect(again).toBe(0);
    const outbound2 = await env.explorer.relationships.outbound(WALLET_A, 10);
    expect(outbound2.find((r) => r.dst === TOKEN)!.txCount).toBe(1);
  });
});
