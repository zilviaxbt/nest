import { describe, expect, it } from "vitest";

import { fakeClient, makeEnv, topic, uint } from "../test/kit";
import type { StoredBlock, StoredLog } from "../types";
import { META_EXPLORER_LAST_BLOCK } from "../indexers/core/CoreIndexer";
import { TRANSFER_TOPIC } from "../indexers/core/decode";
import { META_NFT_BACKFILL_FLOOR, NftBackfiller } from "./NftBackfiller";

const ZERO = "0x0000000000000000000000000000000000000000";
const WALLET_A = "0x1111111111111111111111111111111111111111";
const WALLET_B = "0x2222222222222222222222222222222222222222";
const NFT = "0x4444444444444444444444444444444444444444";

function seedBlock(number: number): StoredBlock {
  return {
    number,
    hash: `0xb${number}`,
    parentHash: null,
    ts: number * 10,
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
  };
}

function nftLog(over: Partial<StoredLog>): StoredLog {
  return {
    txHash: "0xl0",
    logIndex: 0,
    blockNumber: 10,
    ts: 100,
    address: NFT,
    topic0: TRANSFER_TOPIC,
    topic1: topic(ZERO),
    topic2: topic(WALLET_A),
    topic3: uint(1n),
    data: "0x",
    eventName: "Transfer",
    decoded: null,
    decoder: null,
    ...over,
  };
}

async function setup() {
  const env = makeEnv();
  await env.explorer.blocks.upsertMany([seedBlock(10), seedBlock(20)]);
  await env.explorer.meta.setNumber(META_EXPLORER_LAST_BLOCK, 20);
  // History (already-stored logs): mint at 10, transfer A→B at 15, plus rows
  // the derivation must ignore (ERC-20 3-topic, foreign event, tokenId 2 mint).
  await env.explorer.logs.upsertMany([
    nftLog({ txHash: "0xmint", blockNumber: 10, ts: 100 }),
    nftLog({
      txHash: "0xmove",
      blockNumber: 15,
      ts: 150,
      topic1: topic(WALLET_A),
      topic2: topic(WALLET_B),
    }),
    nftLog({ txHash: "0xerc20", blockNumber: 16, topic3: null, data: uint(5n) }),
    nftLog({ txHash: "0xother", blockNumber: 16, topic0: "0xdead" }),
    nftLog({ txHash: "0xmint2", blockNumber: 18, ts: 180, topic3: uint(2n), topic2: topic(WALLET_B) }),
  ]);
  const client = fakeClient({ head: 25 });
  const backfiller = new NftBackfiller(
    env.explorer,
    client,
    // chunkBlocks 4 forces a multi-chunk BACKWARD walk: the newest transfer is
    // processed before the mint, so ownership must be latest-wins, not last-write.
    { enabled: true, chunkBlocks: 4, pauseMs: 0, maxLagBlocks: 1_000, gateSleepMs: 1 },
    env.logger,
  );
  return { env, backfiller };
}

describe("NftBackfiller", () => {
  it("derives full historical ownership from stored logs — no RPC", async () => {
    const { env, backfiller } = await setup();
    await backfiller.run();

    // token 1: minted to A at 10, moved to B at 15 → owner B despite the
    // backward walk applying block 15 before block 10.
    const t1 = await env.explorer.nft.getToken(NFT, "1");
    expect(t1?.owner).toBe(WALLET_B);
    expect(t1?.lastBlock).toBe(15);
    expect((await env.explorer.nft.getToken(NFT, "2"))?.owner).toBe(WALLET_B);

    // Only real ERC-721 logs became transfers (not the ERC-20/foreign rows).
    expect(await env.explorer.nft.count()).toBe(3);

    // Floor watermark reached the lowest indexed block.
    expect(await env.explorer.meta.getNumber(META_NFT_BACKFILL_FLOOR)).toBe(10);
  });

  it("is idempotent: a full re-run changes nothing", async () => {
    const { env, backfiller } = await setup();
    await backfiller.run();
    await env.explorer.meta.setNumber(META_NFT_BACKFILL_FLOOR, 20); // force a rescan
    await backfiller.run();

    expect(await env.explorer.nft.count()).toBe(3);
    expect((await env.explorer.nft.getToken(NFT, "1"))?.owner).toBe(WALLET_B);
  });

  it("resumes below a persisted floor instead of rescanning", async () => {
    const { env, backfiller } = await setup();
    // Pretend a prior run already covered [16, 20]: resume walks 15 downward,
    // so the mint (10) and the move (15) are derived but 0xmint2 (18) is not.
    await env.explorer.meta.setNumber(META_NFT_BACKFILL_FLOOR, 16);
    await backfiller.run();

    expect(await env.explorer.nft.count()).toBe(2);
    expect(await env.explorer.nft.getToken(NFT, "2")).toBeUndefined();
    expect(await env.explorer.meta.getNumber(META_NFT_BACKFILL_FLOOR)).toBe(10);
  });

  it("does nothing once complete or when disabled", async () => {
    const { env, backfiller } = await setup();
    await backfiller.run();
    const countAfter = await env.explorer.nft.count();

    // Complete: floor <= bottom → early return (no rescan).
    await backfiller.run();
    expect(await env.explorer.nft.count()).toBe(countAfter);

    // Kill switch.
    const env2 = makeEnv();
    await env2.explorer.blocks.upsertMany([seedBlock(10)]);
    await env2.explorer.logs.upsertMany([nftLog({})]);
    const off = new NftBackfiller(
      env2.explorer,
      fakeClient({ head: 25 }),
      { enabled: false, chunkBlocks: 4, pauseMs: 0, maxLagBlocks: 0, gateSleepMs: 1 },
      env2.logger,
    );
    await off.run();
    expect(await env2.explorer.nft.count()).toBe(0);
  });
});
