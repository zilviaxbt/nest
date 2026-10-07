import { describe, expect, it } from "vitest";

import { makeEnv, topic } from "../test/kit";
import type { StoredLog, StoredNftTransfer, StoredTransaction } from "../types";
import { META_EXPLORER_LAST_BLOCK } from "../indexers/core/CoreIndexer";
import { SEAPORT_ORDER_FULFILLED_TOPIC } from "./decoders/seaport";
import {
  allocateProRata,
  META_NFT_SALES_BLOCK,
  NftSaleNormalizer,
} from "./NftSaleNormalizer";

const ZERO = "0x0000000000000000000000000000000000000000";
const SELLER = "0x1111111111111111111111111111111111111111";
const BUYER = "0x2222222222222222222222222222222222222222";
const OTHER = "0x9999999999999999999999999999999999999999";
const NFT = "0x4444444444444444444444444444444444444444";
const WETH = "0x5555555555555555555555555555555555555555";
const MARKET = "0x8888888888888888888888888888888888888888";
const SEAPORT = "0x0000000000000068f116a894984e2db1123eb395";
const ZONE = "0x7777777777777777777777777777777777777777";
const ETH = 10n ** 18n;

/* Same hand-encoding as seaport.test.ts (layout documented there). */
function w(v: bigint | string): string {
  if (typeof v === "bigint") return v.toString(16).padStart(64, "0");
  return v.slice(2).toLowerCase().padStart(64, "0");
}
function seaportListingData(buyer: string, seller: string, priceWei: bigint): string {
  // offer = [ERC721 NFT #1], consideration = [native priceWei -> seller].
  return (
    "0x" +
    "ab".repeat(32) +
    w(buyer) +
    w(128n) +
    w(288n) + // 128 + (1 + 4) * 32
    w(1n) +
    w(2n) + w(NFT) + w(1n) + w(1n) +
    w(1n) +
    w(0n) + w(ZERO) + w(0n) + w(priceWei) + w(seller)
  );
}

function log(over: Partial<StoredLog>): StoredLog {
  return {
    txHash: "0xt1",
    logIndex: 0,
    blockNumber: 100,
    ts: 1_000,
    address: SEAPORT,
    topic0: SEAPORT_ORDER_FULFILLED_TOPIC,
    topic1: topic(SELLER),
    topic2: topic(ZONE),
    topic3: null,
    data: "0x",
    eventName: null,
    decoded: null,
    decoder: null,
    ...over,
  };
}

function transfer(over: Partial<StoredNftTransfer>): StoredNftTransfer {
  return {
    txHash: "0xt1",
    logIndex: 1,
    blockNumber: 100,
    ts: 1_000,
    contract: NFT,
    tokenId: "1",
    from: SELLER,
    to: BUYER,
    ...over,
  };
}

function tx(over: Partial<StoredTransaction>): StoredTransaction {
  return {
    hash: "0xt1",
    blockNumber: 100,
    blockHash: null,
    ts: 1_000,
    txIndex: 0,
    from: BUYER,
    to: MARKET,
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
    ...over,
  };
}

function makeNormalizer(env: ReturnType<typeof makeEnv>) {
  return new NftSaleNormalizer(
    env.explorer,
    { tokenPriceNative: async (t: string) => (t === WETH ? 1 : null) },
    env.repos.tokens,
    { enabled: true, chunkBlocks: 1_000, pauseMs: 0, idleMs: 0, wrappedNative: WETH },
    env.logger,
  );
}

async function seedWatermarks(env: ReturnType<typeof makeEnv>, from: number, last: number) {
  await env.explorer.meta.setNumber(META_EXPLORER_LAST_BLOCK, last);
  await env.explorer.meta.setNumber(META_NFT_SALES_BLOCK, from - 1);
}

describe("NftSaleNormalizer", () => {
  it("drops identical fill topics emitted by an unregistered contract", async () => {
    const env = makeEnv();
    await seedWatermarks(env, 100, 200);
    await env.explorer.logs.insertMany([log({ address: OTHER, data: seaportListingData(BUYER, SELLER, 999n * ETH) })]);
    await makeNormalizer(env).runOnce();
    expect(await env.explorer.nftMarket.saleCount()).toBe(0);
    env.db.close();
  });

  it("does not turn a forged event into a canonical venue sale even alongside real movements", async () => {
    const env = makeEnv();
    await seedWatermarks(env, 100, 200);
    await env.explorer.logs.insertMany([log({ address: OTHER, data: seaportListingData(BUYER, SELLER, 999n * ETH) })]);
    await env.explorer.nft.upsertTransfers([transfer({})]);
    await env.explorer.transactions.upsertMany([tx({ value: ETH.toString() })]);
    await makeNormalizer(env).runOnce();
    const sales = await env.explorer.nftMarket.salesByContract(NFT, 10);
    expect(sales).toHaveLength(1);
    expect(sales[0]).toMatchObject({ venue: "unattributed", priceNative: 1 });
    env.db.close();
  });

  it("requires transfer evidence even when the event supplies both parties", async () => {
    const env = makeEnv();
    await seedWatermarks(env, 100, 200);
    await env.explorer.logs.insertMany([log({ data: seaportListingData(BUYER, SELLER, ETH) })]);
    await makeNormalizer(env).runOnce();
    expect(await env.explorer.nftMarket.saleCount()).toBe(0);
    env.db.close();
  });

  it("rejects canonical event items whose seller/recipient disagree with the actual transfer", async () => {
    const env = makeEnv();
    await seedWatermarks(env, 100, 200);
    await env.explorer.logs.insertMany([log({ data: seaportListingData(BUYER, SELLER, ETH) })]);
    await env.explorer.nft.upsertTransfers([transfer({ to: OTHER })]);
    await makeNormalizer(env).runOnce();
    expect(await env.explorer.nftMarket.saleCount()).toBe(0);
    env.db.close();
  });
  it("initializes its watermark at the live head on first run (tail-only)", async () => {
    const env = makeEnv();
    await env.explorer.meta.setNumber(META_EXPLORER_LAST_BLOCK, 500);
    const norm = makeNormalizer(env);
    expect(await norm.runOnce()).toBe(false);
    expect(await env.explorer.meta.getNumber(META_NFT_SALES_BLOCK)).toBe(500);
  });

  it("turns a venue fill event into one canonical sale row (and claims its tx)", async () => {
    const env = makeEnv();
    await seedWatermarks(env, 100, 200);
    await env.explorer.logs.insertMany([
      log({ data: seaportListingData(BUYER, SELLER, 2n * ETH) }),
    ]);
    // The same tx ALSO carries the NFT transfer and native value — the venue
    // pass claims the tx, so the fallback matcher must not double-write it.
    await env.explorer.nft.upsertTransfers([transfer({})]);
    await env.explorer.transactions.upsertMany([tx({ value: (2n * ETH).toString() })]);

    const norm = makeNormalizer(env);
    expect(await norm.runOnce()).toBe(true);

    const sales = await env.explorer.nftMarket.salesByContract(NFT, 10);
    expect(sales).toHaveLength(1);
    expect(sales[0]).toMatchObject({
      txHash: "0xt1",
      logIndex: 0,
      fillIndex: 0,
      contract: NFT,
      tokenId: "1",
      standard: "erc721",
      buyer: BUYER,
      seller: SELLER,
      venue: "seaport",
      kind: "sale",
      currency: null,
      priceRaw: (2n * ETH).toString(),
      priceNative: 2,
    });
    // Success-only watermark advanced through the chunk.
    expect(await env.explorer.meta.getNumber(META_NFT_SALES_BLOCK)).toBe(200);
  });

  it("patches zero-address parties from the same-tx transfer join", async () => {
    const env = makeEnv();
    await seedWatermarks(env, 100, 200);
    // matchOrders shape: recipient (buyer) emitted as 0x0.
    await env.explorer.logs.insertMany([
      log({ data: seaportListingData(ZERO, SELLER, ETH) }),
    ]);
    await env.explorer.nft.upsertTransfers([transfer({})]);
    const norm = makeNormalizer(env);
    await norm.runOnce();
    const sales = await env.explorer.nftMarket.salesByContract(NFT, 10);
    expect(sales).toHaveLength(1);
    expect(sales[0].buyer).toBe(BUYER); // from the transfer's to_addr
  });

  it("fallback-matches an EOA-to-EOA mediated transfer with native payment", async () => {
    const env = makeEnv();
    await seedWatermarks(env, 100, 200);
    await env.explorer.nft.upsertTransfers([transfer({ txHash: "0xm1" })]);
    await env.explorer.transactions.upsertMany([
      tx({ hash: "0xm1", value: (3n * ETH).toString() }),
    ]);
    const norm = makeNormalizer(env);
    await norm.runOnce();

    const sales = await env.explorer.nftMarket.salesByContract(NFT, 10);
    expect(sales).toHaveLength(1);
    expect(sales[0]).toMatchObject({
      venue: "unattributed",
      kind: "sale",
      buyer: BUYER,
      seller: SELLER,
      currency: null,
      priceNative: 3,
    });
  });

  it("fallback-matches a WETH-paid sale (payment leg to the seller)", async () => {
    const env = makeEnv();
    await seedWatermarks(env, 100, 200);
    await env.explorer.nft.upsertTransfers([transfer({ txHash: "0xw1" })]);
    await env.explorer.transactions.upsertMany([tx({ hash: "0xw1", value: "0" })]);
    await env.explorer.tokenTransfers.insertMany([
      {
        chainId: 0,
        txHash: "0xw1",
        logIndex: 5,
        blockNumber: 100,
        ts: 1_000,
        token: WETH,
        from: BUYER,
        to: SELLER,
        amount: (4n * ETH).toString(),
        decimals: 18,
        symbol: "WETH",
        name: null,
        isMint: 0,
        isBurn: 0,
      },
    ]);
    const norm = makeNormalizer(env);
    await norm.runOnce();

    const sales = await env.explorer.nftMarket.salesByContract(NFT, 10);
    expect(sales).toHaveLength(1);
    expect(sales[0]).toMatchObject({
      venue: "unattributed",
      kind: "sale",
      currency: WETH,
      priceRaw: (4n * ETH).toString(),
      priceNative: 4, // WETH is 1:1 native
    });
  });

  it("asks for the fallback's transactions and WETH legs within the chunk's blocks (Plan A PR-2 ranged hash sets)", async () => {
    const env = makeEnv();
    await seedWatermarks(env, 100, 200);
    await env.explorer.nft.upsertTransfers([transfer({ txHash: "0xw1" })]);
    await env.explorer.transactions.upsertMany([tx({ hash: "0xw1", value: "0" })]);
    const ranges: unknown[][] = [];
    const market = env.explorer.nftMarket;
    const txs = market.transactionsByHashes.bind(market);
    const legs = market.tokenTransfersByTxHashes.bind(market);
    market.transactionsByHashes = (hashes, from, to) => {
      ranges.push(["transactions", hashes, from, to]);
      return txs(hashes, from, to);
    };
    market.tokenTransfersByTxHashes = (hashes, token, from, to) => {
      ranges.push(["weth", hashes, token, from, to]);
      return legs(hashes, token, from, to);
    };
    await makeNormalizer(env).runOnce();
    // The chunk is (watermark 99, last 200]: every open hash's transaction is inside it.
    expect(ranges).toEqual([
      ["transactions", ["0xw1"], 100, 200],
      ["weth", ["0xw1"], WETH, 100, 200],
    ]);
  });

  it("does NOT match transfers without payment, direct transfers, or contract parties", async () => {
    const env = makeEnv();
    await seedWatermarks(env, 100, 200);
    await env.explorer.nft.upsertTransfers([
      // No payment at all.
      transfer({ txHash: "0xn1", tokenId: "2" }),
      // Direct transferFrom: the tx's target IS the NFT contract.
      transfer({ txHash: "0xn2", tokenId: "3" }),
      // Recipient is a known contract (staking deposit, not a sale).
      transfer({ txHash: "0xn3", tokenId: "4", to: OTHER }),
    ]);
    await env.explorer.transactions.upsertMany([
      tx({ hash: "0xn1", value: "0" }),
      tx({ hash: "0xn2", to: NFT, value: ETH.toString() }),
      tx({ hash: "0xn3", value: ETH.toString() }),
    ]);
    await env.explorer.addresses.touchMany([
      { address: OTHER, ts: 1, block: 1, isContract: true },
    ]);
    const norm = makeNormalizer(env);
    await norm.runOnce();
    expect(await env.explorer.nftMarket.saleCount()).toBe(0);
  });

  it("classifies mints with the tx value as the price, pro-rata across legs", async () => {
    const env = makeEnv();
    await seedWatermarks(env, 100, 200);
    await env.explorer.nft.upsertTransfers([
      transfer({ txHash: "0xmint", logIndex: 1, tokenId: "10", from: ZERO, to: BUYER }),
      transfer({ txHash: "0xmint", logIndex: 2, tokenId: "11", from: ZERO, to: BUYER }),
    ]);
    await env.explorer.transactions.upsertMany([
      tx({ hash: "0xmint", to: NFT, value: ETH.toString() }),
    ]);
    const norm = makeNormalizer(env);
    await norm.runOnce();

    const sales = await env.explorer.nftMarket.salesByContract(NFT, 10);
    expect(sales).toHaveLength(2);
    for (const s of sales) {
      expect(s.kind).toBe("mint");
      expect(s.seller).toBe(ZERO);
      expect(s.buyer).toBe(BUYER);
      expect(s.priceNative).toBe(0.5); // 1 ETH across two mint legs
    }
    // kind is never blended: mints don't count as sales.
    expect(await env.explorer.nftMarket.lifetimeSaleCount(NFT)).toBe(0);
  });

  it("holds the watermark when a chunk fails (success-only)", async () => {
    const env = makeEnv();
    await seedWatermarks(env, 100, 200);
    await env.explorer.nft.upsertTransfers([transfer({ txHash: "0xf1", from: ZERO })]);
    await env.explorer.transactions.upsertMany([tx({ hash: "0xf1", value: ETH.toString() })]);
    const norm = makeNormalizer(env);
    const market = env.explorer.nftMarket as { insertSales: unknown };
    const original = market.insertSales;
    market.insertSales = async () => {
      throw new Error("disk full");
    };
    await expect(norm.runOnce()).rejects.toThrow("disk full");
    expect(await env.explorer.meta.getNumber(META_NFT_SALES_BLOCK)).toBe(99); // held

    // Recovery: the same chunk replays and the watermark advances.
    market.insertSales = original;
    expect(await norm.runOnce()).toBe(true);
    expect(await env.explorer.meta.getNumber(META_NFT_SALES_BLOCK)).toBe(200);
    expect(await env.explorer.nftMarket.saleCount()).toBe(1);
  });

  it("replays are exact no-ops (PK-gated inserts)", async () => {
    const env = makeEnv();
    await seedWatermarks(env, 100, 200);
    await env.explorer.logs.insertMany([log({ data: seaportListingData(BUYER, SELLER, ETH) })]);
    await env.explorer.nft.upsertTransfers([transfer({})]);
    const norm = makeNormalizer(env);
    await norm.runOnce();
    expect(await env.explorer.nftMarket.saleCount()).toBe(1);
    // Force the same range through again.
    await env.explorer.meta.setNumber(META_NFT_SALES_BLOCK, 99);
    await norm.runOnce();
    expect(await env.explorer.nftMarket.saleCount()).toBe(1);
  });
});

describe("allocateProRata", () => {
  it("splits with the remainder on leg 0 so parts sum exactly", () => {
    expect(allocateProRata("10", 3)).toEqual(["4", "3", "3"]);
    expect(allocateProRata("10", 1)).toEqual(["10"]);
    expect(allocateProRata("0", 2)).toEqual(["0", "0"]);
    expect(allocateProRata("bogus", 2)).toEqual(["0", "0"]); // skip, never guess
  });
});
