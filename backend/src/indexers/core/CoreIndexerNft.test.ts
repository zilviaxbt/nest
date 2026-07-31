import { describe, expect, it } from "vitest";

import { fakeClient, makeEnv, topic, uint } from "../../test/kit";
import type { RpcBlock, RpcReceipt } from "../../types";
import { CoreIndexer } from "./CoreIndexer";
import { TRANSFER_TOPIC, ZERO_ADDRESS } from "./decode";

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
    const logs = await env.explorer.logs.byTx("0xtxa");
    expect(logs).toHaveLength(3);
  });
});
