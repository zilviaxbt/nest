import { AbiCoder } from "ethers";
import { describe, expect, it } from "vitest";

import { fakeClient, makeEnv, topic, uint } from "../../test/kit";
import type { RpcBlock, RpcReceipt } from "../../types";
import { CoreIndexer } from "./CoreIndexer";
import {
  decode1155Batch,
  decode1155Single,
  TRANSFER_BATCH_TOPIC,
  TRANSFER_SINGLE_TOPIC,
  TRANSFER_TOPIC,
  ZERO_ADDRESS,
} from "./decode";

const WALLET_A = "0x1111111111111111111111111111111111111111";
const WALLET_B = "0x2222222222222222222222222222222222222222";
const NFT = "0x4444444444444444444444444444444444444444";
const TOKEN = "0x3333333333333333333333333333333333333333";

function fixtures(): { block: RpcBlock; receipts: Record<string, RpcReceipt> } {
  const block: RpcBlock = {
    number: 50,
    hash: "0xblockhash",
    parentHash: "0xparent",
    timestamp: 1_700_000_000,
    miner: null,
    gasUsed: 21000n,
    gasLimit: 30_000_000n,
    baseFeePerGas: 7n,
    transactions: [
      {
        hash: "0xtxa",
        from: WALLET_A,
        to: NFT,
        value: 0n,
        nonce: 1,
        gasLimit: 60000n,
        gasPrice: 10n,
        maxFeePerGas: null,
        maxPriorityFeePerGas: null,
        type: 0,
        data: "0x1234abcd",
        index: 0,
      },
    ],
  };
  const receipts: Record<string, RpcReceipt> = {
    "0xtxa": {
      hash: "0xtxa",
      status: 1,
      gasUsed: 51000n,
      effectiveGasPrice: 10n,
      contractAddress: null,
      logs: [
        // ERC-721 mint: 4-topic Transfer, tokenId 7 indexed.
        {
          address: NFT,
          topics: [TRANSFER_TOPIC, topic(ZERO_ADDRESS), topic(WALLET_A), uint(7n)],
          data: "0x",
          index: 0,
        },
        // ERC-721 move of tokenId 7 in the SAME block, later log — must win.
        {
          address: NFT,
          topics: [TRANSFER_TOPIC, topic(WALLET_A), topic(WALLET_B), uint(7n)],
          data: "0x",
          index: 1,
        },
        // ERC-20 (3 topics, value in data) — must NOT become an NFT row.
        {
          address: TOKEN,
          topics: [TRANSFER_TOPIC, topic(WALLET_A), topic(WALLET_B)],
          data: uint(500n),
          index: 2,
        },
      ],
    },
  };
  return { block, receipts };
}

function makeIndexer(nftEnabled: boolean) {
  const env = makeEnv();
  const { block, receipts } = fixtures();
  const client = fakeClient({ head: 60, blocks: { 50: block }, receipts });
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
      nftEnabled,
    },
    env.logger,
  );
  return { env, indexer, block, receipts };
}

describe("CoreIndexer NFT live path", () => {
  it("decodes 4-topic Transfers into nftTransfers (ERC-20 stays separate)", async () => {
    const { indexer, block, receipts } = makeIndexer(true);
    const decoded = await indexer.decodeBlock(block, new Map(Object.entries(receipts)));

    expect(decoded.nftTransfers).toHaveLength(2);
    expect(decoded.nftTransfers[0]).toEqual({
      txHash: "0xtxa",
      logIndex: 0,
      blockNumber: 50,
      ts: 1_700_000_000,
      contract: NFT,
      tokenId: "7",
      from: ZERO_ADDRESS,
      to: WALLET_A,
    });
    // The ERC-20 transfer went to tokenTransfers, not nftTransfers.
    expect(decoded.tokenTransfers).toHaveLength(1);
    expect(decoded.tokenTransfers[0].token).toBe(TOKEN);
    // The raw ERC-721 logs are still stored as log rows with decoded tokenId.
    const nftLog = decoded.logs.find((l) => l.logIndex === 0)!;
    expect(nftLog.eventName).toBe("Transfer");
    expect(JSON.parse(nftLog.decoded!)).toEqual({ from: ZERO_ADDRESS, to: WALLET_A, tokenId: "7" });
  });

  it("persists ownership latest-wins within the window (same-block log order)", async () => {
    const { env, indexer } = makeIndexer(true);
    await indexer.ingestBlock(50);

    expect(await env.explorer.nft.count()).toBe(2);
    const token = await env.explorer.nft.getToken(NFT, "7");
    expect(token?.owner).toBe(WALLET_B); // log 1 beat log 0
    expect(token?.lastBlock).toBe(50);
    expect(token?.lastLogIndex).toBe(1);

    // Re-ingest (restart / shallow reorg) stays idempotent.
    await indexer.ingestBlock(50);
    expect(await env.explorer.nft.count()).toBe(2);
    expect((await env.explorer.nft.getToken(NFT, "7"))?.owner).toBe(WALLET_B);
  });

  it("is gated by the NFT kill switch (logs still stored)", async () => {
    const { env, indexer } = makeIndexer(false);
    await indexer.ingestBlock(50);

    expect(await env.explorer.nft.count()).toBe(0);
    expect(await env.explorer.nft.getToken(NFT, "7")).toBeUndefined();
    // The generic log row is kept either way — flipping the flag on later loses
    // nothing (the backfiller derives ownership from these rows).
    const logs = await env.explorer.logs.byTx("0xtxa", 50);
    expect(logs).toHaveLength(3);
  });
});

/* ------------------------------- ERC-1155 -------------------------------- */

const OPERATOR = "0x5555555555555555555555555555555555555555";
const abi = AbiCoder.defaultAbiCoder();

/** TransferSingle data: two static words (id, value). */
function singleData(id: bigint, value: bigint): string {
  return uint(id) + uint(value).slice(2);
}

function fixtures1155(): { block: RpcBlock; receipts: Record<string, RpcReceipt> } {
  const block: RpcBlock = {
    number: 60,
    hash: "0xblockhash60",
    parentHash: "0xparent60",
    timestamp: 1_700_000_100,
    miner: null,
    gasUsed: 21000n,
    gasLimit: 30_000_000n,
    baseFeePerGas: 7n,
    transactions: [
      {
        hash: "0xtx1155",
        from: WALLET_A,
        to: NFT,
        value: 0n,
        nonce: 2,
        gasLimit: 60000n,
        gasPrice: 10n,
        maxFeePerGas: null,
        maxPriorityFeePerGas: null,
        type: 0,
        data: "0xdeadbeef",
        index: 0,
      },
    ],
  };
  const receipts: Record<string, RpcReceipt> = {
    "0xtx1155": {
      hash: "0xtx1155",
      status: 1,
      gasUsed: 51000n,
      effectiveGasPrice: 10n,
      contractAddress: null,
      logs: [
        // Mint of 5× token 7 (TransferSingle; id/value in data).
        {
          address: NFT,
          topics: [TRANSFER_SINGLE_TOPIC, topic(OPERATOR), topic(ZERO_ADDRESS), topic(WALLET_A)],
          data: singleData(7n, 5n),
          index: 0,
        },
        // Batch A→B: 2× token 7 and 3× token 8 — expands to two legs.
        {
          address: NFT,
          topics: [TRANSFER_BATCH_TOPIC, topic(OPERATOR), topic(WALLET_A), topic(WALLET_B)],
          data: abi.encode(["uint256[]", "uint256[]"], [[7n, 8n], [2n, 3n]]),
          index: 1,
        },
        // Malformed batch (not word-aligned): raw log stored, no legs derived.
        {
          address: NFT,
          topics: [TRANSFER_BATCH_TOPIC, topic(OPERATOR), topic(WALLET_A), topic(WALLET_B)],
          data: "0x1234",
          index: 2,
        },
      ],
    },
  };
  return { block, receipts };
}

function makeIndexer1155(nftEnabled: boolean) {
  const env = makeEnv();
  const { block, receipts } = fixtures1155();
  const client = fakeClient({ head: 70, blocks: { 60: block }, receipts });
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
      nftEnabled,
    },
    env.logger,
  );
  return { env, indexer, block, receipts };
}

describe("CoreIndexer ERC-1155 live path", () => {
  it("decodes TransferSingle and expands TransferBatch to one leg per (id, value)", async () => {
    const { indexer, block, receipts } = makeIndexer1155(true);
    const decoded = await indexer.decodeBlock(block, new Map(Object.entries(receipts)));

    expect(decoded.nft1155Transfers).toHaveLength(3);
    expect(decoded.nft1155Transfers[0]).toEqual({
      txHash: "0xtx1155",
      logIndex: 0,
      transferIndex: 0,
      blockNumber: 60,
      ts: 1_700_000_100,
      contract: NFT,
      tokenId: "7",
      from: ZERO_ADDRESS,
      to: WALLET_A,
      amount: "5",
    });
    // Batch legs share (tx, log) and differ by transferIndex.
    const batchLegs = decoded.nft1155Transfers.filter((t) => t.logIndex === 1);
    expect(batchLegs.map((t) => [t.transferIndex, t.tokenId, t.amount])).toEqual([
      [0, "7", "2"],
      [1, "8", "3"],
    ]);

    // Log rows: decoded JSON on well-formed logs, null on the malformed batch.
    const singleLog = decoded.logs.find((l) => l.logIndex === 0)!;
    expect(singleLog.eventName).toBe("TransferSingle");
    expect(singleLog.decoder).toBe("erc1155@v1");
    expect(JSON.parse(singleLog.decoded!)).toEqual({
      operator: OPERATOR,
      from: ZERO_ADDRESS,
      to: WALLET_A,
      tokenId: "7",
      amount: "5",
    });
    const batchLog = decoded.logs.find((l) => l.logIndex === 1)!;
    expect(JSON.parse(batchLog.decoded!)).toEqual({
      operator: OPERATOR,
      from: WALLET_A,
      to: WALLET_B,
      tokenIds: ["7", "8"],
      amounts: ["2", "3"],
    });
    const malformed = decoded.logs.find((l) => l.logIndex === 2)!;
    expect(malformed.eventName).toBe("TransferBatch");
    expect(malformed.decoded).toBeNull();
  });

  it("persists additive balances and stays idempotent on re-ingest", async () => {
    const { env, indexer } = makeIndexer1155(true);
    await indexer.ingestBlock(60);

    expect(await env.explorer.nft.count1155()).toBe(3);
    expect((await env.explorer.nft.get1155Balance(NFT, "7", WALLET_A))?.amount).toBe("3"); // +5 -2
    expect((await env.explorer.nft.get1155Balance(NFT, "7", WALLET_B))?.amount).toBe("2");
    expect((await env.explorer.nft.get1155Balance(NFT, "8", WALLET_B))?.amount).toBe("3");

    // Re-ingest (restart / shallow reorg): the insert-reports-new guard means
    // no delta is applied twice — balances unchanged.
    await indexer.ingestBlock(60);
    expect(await env.explorer.nft.count1155()).toBe(3);
    expect((await env.explorer.nft.get1155Balance(NFT, "7", WALLET_A))?.amount).toBe("3");
    expect((await env.explorer.nft.get1155Balance(NFT, "7", WALLET_B))?.amount).toBe("2");
  });

  it("is gated by the NFT kill switch (raw 1155 logs still stored)", async () => {
    const { env, indexer } = makeIndexer1155(false);
    await indexer.ingestBlock(60);

    expect(await env.explorer.nft.count1155()).toBe(0);
    const logs = await env.explorer.logs.byTx("0xtx1155", 60);
    expect(logs).toHaveLength(3);
    expect(logs[0].eventName).toBe("TransferSingle");
  });
});

describe("ERC-1155 data decoders", () => {
  it("decodes TransferSingle words", () => {
    expect(decode1155Single(singleData(2n ** 200n, 42n))).toEqual({
      tokenId: (2n ** 200n).toString(),
      amount: "42",
    });
    expect(decode1155Single("0x")).toBeNull();
    expect(decode1155Single(uint(7n))).toBeNull(); // one word — value missing
  });

  it("decodes TransferBatch arrays and rejects malformed layouts", () => {
    const good = abi.encode(["uint256[]", "uint256[]"], [[1n, 2n, 3n], [10n, 20n, 30n]]);
    expect(decode1155Batch(good)).toEqual([
      { tokenId: "1", amount: "10" },
      { tokenId: "2", amount: "20" },
      { tokenId: "3", amount: "30" },
    ]);
    expect(decode1155Batch(abi.encode(["uint256[]", "uint256[]"], [[], []]))).toEqual([]);

    // Mismatched lengths, truncated data, hostile length word.
    const mismatched = abi.encode(["uint256[]", "uint256[]"], [[1n, 2n], [10n]]);
    expect(decode1155Batch(mismatched)).toBeNull();
    expect(decode1155Batch(good.slice(0, good.length - 64))).toBeNull();
    const hostile = uint(64n) + uint(96n).slice(2) + uint(2n ** 250n).slice(2);
    expect(decode1155Batch(hostile)).toBeNull();
  });
});
