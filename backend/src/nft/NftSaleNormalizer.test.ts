import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { IExplorerRepositories } from "../database/repositories/explorer";
import { makeEnv, RecordingLogger, topic } from "../test/kit";
import type { ILogger, LogMeta } from "../interfaces";
import type { StoredLog, StoredNft1155Transfer, StoredNftTransfer, StoredTransaction } from "../types";
import { META_EXPLORER_LAST_BLOCK } from "../indexers/core/CoreIndexer";
import { SEAPORT_ORDER_FULFILLED_TOPIC } from "./decoders/seaport";
import { KNOWN_STABLECOIN_ADDRESSES } from "../pricing/PriceService";
import { HistoricalNativeUsd } from "../pricing/HistoricalNativeUsd";
import { MAX_LIVE_CATCHUP_BLOCKS } from "../indexer/LogPoller";
import {
  allocateProRata,
  type INftSaleRates,
  META_NFT_SALES_BLOCK,
  NftSaleNormalizer,
  PROVENANCE_LOG_EVERY_MS,
  STABLE_RATE_WAIT_MAX_LAG_BLOCKS,
  stableToNative,
} from "./NftSaleNormalizer";
import { venueBySlug } from "./venueRegistry";

const ZERO = "0x0000000000000000000000000000000000000000";
const SELLER = "0x1111111111111111111111111111111111111111";
const BUYER = "0x2222222222222222222222222222222222222222";
const FEES = "0x3333333333333333333333333333333333333333";
const OTHER = "0x9999999999999999999999999999999999999999";
const ROUTER = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
/** A third party that calls Seaport's match functions and keeps the spread. */
const MATCHER = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const NFT = "0x4444444444444444444444444444444444444444";
const WETH = "0x5555555555555555555555555555555555555555";
const MARKET = "0x8888888888888888888888888888888888888888";
/** The registered Seaport emitter, read from the same registry the normalizer trusts. */
const SEAPORT = venueBySlug("seaport")!.settlementContracts[0];
const ZONE = "0x7777777777777777777777777777777777777777";
const ETH = 10n ** 18n;
/** Global Dollar (Paxos), 6 decimals: the stablecoin KNOWN_STABLECOIN_ADDRESSES lists. */
const USDG = "0x5fc5360d0400a0fd4f2af552add042d716f1d168";
/** An ERC-20 that is no stablecoin known by address (a memecoin). */
const MEME = "0xcccccccccccccccccccccccccccccccccccccccc";

/* Same hand-encoding as seaport.test.ts (layout documented there). */
function w(v: bigint | string): string {
  if (typeof v === "bigint") return v.toString(16).padStart(64, "0");
  return v.slice(2).toLowerCase().padStart(64, "0");
}

/** SpentItem: (itemType, token, identifier, amount) — 4 static words. */
function spent(itemType: bigint, token: string, id: bigint, amount: bigint): string {
  return w(itemType) + w(token) + w(id) + w(amount);
}

/** ReceivedItem: SpentItem + recipient — 5 static words. */
function received(itemType: bigint, token: string, id: bigint, amount: bigint, recipient: string): string {
  return spent(itemType, token, id, amount) + w(recipient);
}

/** Assemble the full data payload from item hex bodies (offsets computed). */
function orderData(opts: { recipient: string; offer: string[]; consideration: string[] }): string {
  const offerOffset = 4n * 32n; // after the 4 head words
  const considerationOffset = offerOffset + BigInt(1 + 4 * opts.offer.length) * 32n;
  return (
    "0x" +
    "ab".repeat(32) +
    w(opts.recipient) +
    w(offerOffset) +
    w(considerationOffset) +
    w(BigInt(opts.offer.length)) +
    opts.offer.join("") +
    w(BigInt(opts.consideration.length)) +
    opts.consideration.join("")
  );
}

/** NFT #id as an offer-side item: ERC-721, or `amount` units of an ERC-1155. */
const erc721 = (id = 1n): string => spent(2n, NFT, id, 1n);
const erc1155 = (amount: bigint, id = 1n): string => spent(3n, NFT, id, amount);

/** Listing: the offerer (topic1) sells `item` to the event recipient for native `priceWei`. */
function seaportListingData(buyer: string, seller: string, priceWei: bigint, item = erc721()): string {
  return orderData({
    recipient: buyer,
    offer: [item],
    consideration: [received(0n, ZERO, 0n, priceWei, seller)],
  });
}

/**
 * Accepted bid: the bidder (the offerer, topic1) offers `priceWei` WETH and
 * takes NFT #1 through a consideration leg; the event recipient is where the
 * WETH went (the seller). The fee leg is redistribution, not the price.
 */
function seaportBidData(seller: string, bidder: string, priceWei: bigint): string {
  return orderData({
    recipient: seller,
    offer: [spent(1n, WETH, 0n, priceWei)],
    consideration: [received(2n, NFT, 1n, 1n, bidder), received(1n, WETH, 0n, priceWei / 100n, FEES)],
  });
}

/** Records every line so the provenance counters can be asserted. */
class CapturingLogger implements ILogger {
  public readonly level = "debug" as const;
  public readonly lines: { level: string; message: string; meta: LogMeta }[] = [];
  debug(message: string, meta: LogMeta = {}): void {
    this.lines.push({ level: "debug", message, meta });
  }
  info(message: string, meta: LogMeta = {}): void {
    this.lines.push({ level: "info", message, meta });
  }
  warn(message: string, meta: LogMeta = {}): void {
    this.lines.push({ level: "warn", message, meta });
  }
  error(message: string, meta: LogMeta = {}): void {
    this.lines.push({ level: "error", message, meta });
  }
  child(): ILogger {
    return this;
  }
  /** The latest chunk debug line's fields. */
  lastChunk(): LogMeta | undefined {
    return this.lines.filter((l) => l.message === "NFT sales chunk normalized").at(-1)?.meta;
  }
  /** Every provenance info line's fields, oldest first. */
  provenanceLines(): LogMeta[] {
    return this.lines.filter((l) => l.level === "info" && l.message.includes("provenance")).map((l) => l.meta);
  }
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

function transfer1155(over: Partial<StoredNft1155Transfer>): StoredNft1155Transfer {
  return {
    txHash: "0xt1",
    logIndex: 2,
    transferIndex: 0,
    blockNumber: 100,
    ts: 1_000,
    contract: NFT,
    tokenId: "1",
    from: SELLER,
    to: BUYER,
    amount: "1",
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

/** A rate source that knows no rate at any moment. */
const NO_RATES: INftSaleRates = {
  ratesAt: async (ts) => new Map(ts.map((t): [number, number | null] => [t, null])),
};

function makeNormalizer(
  env: ReturnType<typeof makeEnv>,
  opts: {
    logger?: ILogger;
    clock?: () => number;
    rates?: INftSaleRates;
    stablecoins?: string[];
    dexWatermark?: () => Promise<number | undefined>;
  } = {},
) {
  return new NftSaleNormalizer(
    env.explorer,
    opts.rates ?? NO_RATES,
    env.repos.tokens,
    {
      enabled: true,
      chunkBlocks: 1_000,
      pauseMs: 0,
      idleMs: 0,
      wrappedNative: WETH,
      stablecoins: opts.stablecoins ?? [],
    },
    opts.logger ?? env.logger,
    { clock: opts.clock, dexWatermark: opts.dexWatermark },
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

  it("keeps every order of an aggregated ERC-1155 execution: one TransferSingle can back several fills", async () => {
    const env = makeEnv();
    await seedWatermarks(env, 100, 200);
    await env.explorer.logs.insertMany([
      log({ logIndex: 0, data: seaportListingData(BUYER, SELLER, ETH, erc1155(1n)) }),
      log({ logIndex: 1, data: seaportListingData(BUYER, SELLER, 2n * ETH, erc1155(2n)) }),
    ]);
    // Seaport moved both orders' units in ONE transfer carrying the summed amount.
    await env.explorer.nft.upsert1155Transfers([transfer1155({ amount: "3" })]);
    await makeNormalizer(env).runOnce();
    const sales = await env.explorer.nftMarket.salesByContract(NFT, 10);
    expect(sales.map((s) => [s.logIndex, s.venue, s.standard, s.amount, s.seller, s.buyer])).toEqual([
      [1, "seaport", "erc1155", "2", SELLER, BUYER],
      [0, "seaport", "erc1155", "1", SELLER, BUYER],
    ]);
  });

  it("rejects an ERC-1155 leg that claims more units than moved", async () => {
    const env = makeEnv();
    await seedWatermarks(env, 100, 200);
    await env.explorer.logs.insertMany([log({ data: seaportListingData(BUYER, SELLER, ETH, erc1155(5n)) })]);
    await env.explorer.nft.upsert1155Transfers([transfer1155({ amount: "3" })]);
    const logger = new CapturingLogger();
    await makeNormalizer(env, { logger }).runOnce();
    expect(await env.explorer.nftMarket.saleCount()).toBe(0);
    expect(logger.lastChunk()).toMatchObject({ inserted: 0, rejectedLegs: 1, selfTradeLegs: 0 });
  });

  it("keeps an accepted bid routed seller -> router -> bidder, with the event's parties", async () => {
    const env = makeEnv();
    await seedWatermarks(env, 100, 200);
    // The bidder is the offerer; the event recipient (who got the WETH) is the seller.
    await env.explorer.logs.insertMany([log({ topic1: topic(BUYER), data: seaportBidData(SELLER, BUYER, 2n * ETH) })]);
    await env.explorer.nft.upsertTransfers([
      transfer({ logIndex: 1, from: SELLER, to: ROUTER }),
      transfer({ logIndex: 2, from: ROUTER, to: BUYER }),
    ]);
    await env.explorer.transactions.upsertMany([tx({ from: SELLER, to: ROUTER })]);
    await makeNormalizer(env).runOnce();
    const sales = await env.explorer.nftMarket.salesByContract(NFT, 10);
    expect(sales).toHaveLength(1);
    expect(sales[0]).toMatchObject({
      venue: "seaport",
      seller: SELLER,
      buyer: BUYER,
      currency: WETH,
      priceRaw: (2n * ETH).toString(),
      priceNative: 2,
    });
  });

  it("rejects a leg whose standard disagrees with the movement (event says ERC-1155, only a 721 moved)", async () => {
    const env = makeEnv();
    await seedWatermarks(env, 100, 200);
    await env.explorer.logs.insertMany([log({ data: seaportListingData(BUYER, SELLER, ETH, erc1155(1n)) })]);
    await env.explorer.nft.upsertTransfers([transfer({})]);
    await makeNormalizer(env).runOnce();
    expect(await env.explorer.nftMarket.saleCount()).toBe(0);
  });

  it("writes no row at all for an unproven leg in a tx sent to Seaport: neither seaport nor unattributed", async () => {
    const env = makeEnv();
    await seedWatermarks(env, 100, 200);
    await env.explorer.logs.insertMany([log({ data: seaportListingData(BUYER, SELLER, ETH) })]);
    // The token went somewhere the event does not say, in a tx the fallback
    // would price as a sale were it sent to any unregistered contract.
    await env.explorer.nft.upsertTransfers([transfer({ to: OTHER })]);
    await env.explorer.transactions.upsertMany([tx({ to: SEAPORT, value: ETH.toString() })]);
    await makeNormalizer(env).runOnce();
    expect(await env.explorer.nftMarket.saleCount()).toBe(0);
  });

  it("accepts the registered emitter in any letter case", async () => {
    const env = makeEnv();
    await seedWatermarks(env, 100, 200);
    const mixedCase = "0x" + SEAPORT.slice(2).toUpperCase();
    await env.explorer.logs.insertMany([log({ address: mixedCase, data: seaportListingData(BUYER, SELLER, ETH) })]);
    await env.explorer.nft.upsertTransfers([transfer({})]);
    await makeNormalizer(env).runOnce();
    const sales = await env.explorer.nftMarket.salesByContract(NFT, 10);
    expect(sales).toHaveLength(1);
    expect(sales[0]).toMatchObject({ venue: "seaport", seller: SELLER, buyer: BUYER });
  });

  it("drops the seller's mirror leg of an offer accepted through matchAdvancedOrders, keeping the bidder's sale", async () => {
    // The production shape behind 984 of 23,455 Seaport legs in the day to
    // 2026-10-07 17:17Z: the seller calls matchAdvancedOrders with themselves as the
    // recipient, so their mirror listing decodes seller -> seller.
    const env = makeEnv();
    await seedWatermarks(env, 100, 200);
    await env.explorer.logs.insertMany([
      log({ logIndex: 0, topic1: topic(BUYER), data: seaportBidData(SELLER, BUYER, ETH) }),
      log({
        logIndex: 1,
        topic1: topic(SELLER),
        topic2: topic(ZERO),
        data: orderData({
          recipient: SELLER,
          offer: [erc721()],
          consideration: [received(1n, WETH, 0n, (99n * ETH) / 100n, SELLER)],
        }),
      }),
    ]);
    await env.explorer.nft.upsertTransfers([transfer({ logIndex: 3 })]);
    await env.explorer.transactions.upsertMany([tx({ from: SELLER, to: SEAPORT })]);
    const logger = new CapturingLogger();
    await makeNormalizer(env, { logger }).runOnce();
    const sales = await env.explorer.nftMarket.salesByContract(NFT, 10);
    expect(sales).toHaveLength(1);
    expect(sales[0]).toMatchObject({
      logIndex: 0,
      venue: "seaport",
      seller: SELLER,
      buyer: BUYER,
      currency: WETH,
      priceRaw: ETH.toString(),
    });
    expect(logger.lastChunk()).toMatchObject({ inserted: 1, rejectedLegs: 1, selfTradeLegs: 1 });
  });

  /**
   * A third party matches a listing with a bid and keeps the spread. Seaport
   * 1.6 names the match caller as both orders' recipient, so the bid decodes
   * caller -> bidder and the listing seller -> caller, while the token moved
   * seller -> bidder: neither leg is proven alone. The shape of
   * 0xef291c9e…ca0c (block 62,228,434: a listing at 1,691e9 wei of WETH
   * matched with a bid of 1,900e9 wei).
   */
  async function seedThirdPartyMatch(
    env: ReturnType<typeof makeEnv>,
    opts: { movedTo?: string; sentTo?: string; value?: bigint; listingRecipient?: string } = {},
  ): Promise<void> {
    await seedWatermarks(env, 100, 200);
    await env.explorer.logs.insertMany([
      log({ logIndex: 0, topic1: topic(BUYER), data: seaportBidData(MATCHER, BUYER, 1_900_000_000_000n) }),
      log({
        logIndex: 1,
        topic1: topic(SELLER),
        data: orderData({
          recipient: opts.listingRecipient ?? MATCHER,
          offer: [erc721()],
          consideration: [received(1n, WETH, 0n, 1_691_000_000_000n, SELLER)],
        }),
      }),
    ]);
    await env.explorer.nft.upsertTransfers([transfer({ logIndex: 2, to: opts.movedTo ?? BUYER })]);
    await env.explorer.transactions.upsertMany([
      tx({ from: MATCHER, to: opts.sentTo ?? SEAPORT, value: (opts.value ?? 0n).toString() }),
    ]);
  }

  it("joins the two halves of a third-party match into one sale, seller -> bidder at what the bidder paid", async () => {
    const env = makeEnv();
    await seedThirdPartyMatch(env);
    const logger = new CapturingLogger();
    await makeNormalizer(env, { logger }).runOnce();
    const sales = await env.explorer.nftMarket.salesByContract(NFT, 10);
    expect(sales).toHaveLength(1);
    expect(sales[0]).toMatchObject({
      logIndex: 0, // the bid: the leg that names the buyer
      fillIndex: 0,
      venue: "seaport",
      kind: "sale",
      seller: SELLER,
      buyer: BUYER,
      currency: WETH,
      priceRaw: "1900000000000", // the bid, not the listing: the matcher kept the spread
    });
    expect(logger.lastChunk()).toMatchObject({ inserted: 1, rejectedLegs: 0, selfTradeLegs: 0 });
  });

  it("claims a joined match's tx: one routed with native value is not also written as unattributed", async () => {
    const env = makeEnv();
    await seedThirdPartyMatch(env, { sentTo: ROUTER, value: ETH });
    await makeNormalizer(env).runOnce();
    const sales = await env.explorer.nftMarket.salesByContract(NFT, 10);
    expect(sales.map((s) => [s.venue, s.seller, s.buyer])).toEqual([["seaport", SELLER, BUYER]]);
  });

  it("joins only halves that meet at one party and whose token moved seller -> bidder", async () => {
    for (const shape of [{ movedTo: OTHER }, { listingRecipient: OTHER }]) {
      const env = makeEnv();
      await seedThirdPartyMatch(env, shape);
      const logger = new CapturingLogger();
      await makeNormalizer(env, { logger }).runOnce();
      expect(await env.explorer.nftMarket.saleCount(), JSON.stringify(shape)).toBe(0);
      expect(logger.lastChunk()).toMatchObject({ inserted: 0, rejectedLegs: 2, selfTradeLegs: 0 });
      expect(logger.provenanceLines().at(-1)).toMatchObject({ sampleRejectedLegTx: "0xt1" });
    }
  });

  it("joins an ERC-1155 listing matched against two bids into two sales, never more units than it offered", async () => {
    const env = makeEnv();
    await seedWatermarks(env, 100, 200);
    const LATE_BIDDER = "0xcccccccccccccccccccccccccccccccccccccccc";
    const bid = (bidder: string): string =>
      orderData({
        recipient: MATCHER,
        offer: [spent(1n, WETH, 0n, ETH)],
        consideration: [received(3n, NFT, 1n, 1n, bidder)],
      });
    await env.explorer.logs.insertMany([
      log({ logIndex: 0, topic1: topic(BUYER), data: bid(BUYER) }),
      log({ logIndex: 1, topic1: topic(OTHER), data: bid(OTHER) }),
      log({ logIndex: 2, topic1: topic(LATE_BIDDER), data: bid(LATE_BIDDER) }),
      log({ logIndex: 3, topic1: topic(SELLER), data: seaportListingData(MATCHER, SELLER, 2n * ETH, erc1155(2n)) }),
    ]);
    // A unit reached each of the three bidders, but the listing offered two.
    await env.explorer.nft.upsert1155Transfers([
      transfer1155({ logIndex: 4, to: BUYER }),
      transfer1155({ logIndex: 5, to: OTHER }),
      transfer1155({ logIndex: 6, to: LATE_BIDDER }),
    ]);
    const logger = new CapturingLogger();
    await makeNormalizer(env, { logger }).runOnce();
    const sales = await env.explorer.nftMarket.salesByContract(NFT, 10);
    expect(sales.map((s) => [s.logIndex, s.seller, s.buyer, s.amount]).sort()).toEqual([
      [0, SELLER, BUYER, "1"],
      [1, SELLER, OTHER, "1"],
    ]);
    // The third bid finds the listing's units spent: dropped and counted.
    expect(logger.lastChunk()).toMatchObject({ inserted: 2, rejectedLegs: 1, selfTradeLegs: 0 });
  });

  it("never joins a match's halves into a sale from an address to itself", async () => {
    // A wash trade through a matcher: the seller's own listing matched with
    // their own bid, so the token moves seller -> seller.
    const env = makeEnv();
    await seedWatermarks(env, 100, 200);
    await env.explorer.logs.insertMany([
      log({ logIndex: 0, topic1: topic(SELLER), data: seaportBidData(MATCHER, SELLER, ETH) }),
      log({ logIndex: 1, topic1: topic(SELLER), data: seaportListingData(MATCHER, SELLER, ETH) }),
    ]);
    await env.explorer.nft.upsertTransfers([transfer({ logIndex: 2, to: SELLER })]);
    const logger = new CapturingLogger();
    await makeNormalizer(env, { logger }).runOnce();
    expect(await env.explorer.nftMarket.saleCount()).toBe(0);
    expect(logger.lastChunk()).toMatchObject({ inserted: 0, rejectedLegs: 2, selfTradeLegs: 0 });
  });

  it("joins a private listing a relayer matched: one event carrying both halves, kept unpriced", async () => {
    // The shape of 0xa8111734…8193 (GoatStreetCashmere #3273): the seller's
    // order offers the token and asks it back for the designated buyer, and
    // the relayer that matched it is the event recipient.
    const env = makeEnv();
    await seedWatermarks(env, 100, 200);
    await env.explorer.logs.insertMany([
      log({
        topic1: topic(SELLER),
        data: orderData({
          recipient: MATCHER,
          offer: [erc721()],
          consideration: [received(0n, ZERO, 0n, ETH, SELLER), received(2n, NFT, 1n, 1n, BUYER)],
        }),
      }),
    ]);
    await env.explorer.nft.upsertTransfers([transfer({ logIndex: 1 })]);
    await env.explorer.transactions.upsertMany([tx({ from: MATCHER, to: SEAPORT })]);
    await makeNormalizer(env).runOnce();
    const sales = await env.explorer.nftMarket.salesByContract(NFT, 10);
    expect(sales).toHaveLength(1);
    expect(sales[0]).toMatchObject({
      fillIndex: 1,
      venue: "seaport",
      seller: SELLER,
      buyer: BUYER,
      currency: null,
      priceRaw: "0",
      priceNative: null,
    });
  });

  it("patches a zero buyer from the transfer that leaves the event's seller, not the token's first transfer", async () => {
    const env = makeEnv();
    await seedWatermarks(env, 100, 200);
    await env.explorer.logs.insertMany([log({ data: seaportListingData(ZERO, SELLER, ETH, erc1155(1n)) })]);
    // A sweep moving units of the same id from another holder first.
    await env.explorer.nft.upsert1155Transfers([
      transfer1155({ logIndex: 1, from: OTHER, to: ROUTER }),
      transfer1155({ logIndex: 2, from: SELLER, to: BUYER }),
    ]);
    await makeNormalizer(env).runOnce();
    const sales = await env.explorer.nftMarket.salesByContract(NFT, 10);
    expect(sales).toHaveLength(1);
    expect(sales[0]).toMatchObject({ venue: "seaport", seller: SELLER, buyer: BUYER });
  });

  it("counts drops on the chunk debug line and reports process totals on an info line at most every 10 minutes", async () => {
    const env = makeEnv();
    await env.explorer.meta.setNumber(META_NFT_SALES_BLOCK, 99);
    await env.explorer.logs.insertMany([
      // Block 100: a look-alike fill from an unregistered emitter.
      log({ txHash: "0xforged", blockNumber: 100, address: OTHER, data: seaportListingData(BUYER, SELLER, ETH) }),
      // Block 150: a genuine-emitter leg with no movement behind it.
      log({ txHash: "0xunproven", blockNumber: 150, data: seaportListingData(BUYER, SELLER, ETH) }),
    ]);
    const logger = new CapturingLogger();
    let now = 0;
    const norm = makeNormalizer(env, { logger, clock: () => now });
    const chunkTo = async (last: number) => {
      await env.explorer.meta.setNumber(META_EXPLORER_LAST_BLOCK, last);
      expect(await norm.runOnce()).toBe(true);
    };

    // The first rejection reports at once.
    await chunkTo(100);
    expect(logger.lastChunk()).toMatchObject({ from: 100, to: 100, inserted: 0, foreignEmitterLogs: 1, rejectedLegs: 0 });
    expect(logger.provenanceLines()).toEqual([
      {
        foreignEmitterLogs: 1,
        rejectedLegs: 0,
        selfTradeLegs: 0,
        sampleForeignEmitterTx: "0xforged",
        sampleRejectedLegTx: null,
      },
    ]);

    // Within the window: counted on the debug line, held from the info line.
    now = PROVENANCE_LOG_EVERY_MS / 2;
    await chunkTo(160);
    expect(logger.lastChunk()).toMatchObject({ from: 101, to: 160, foreignEmitterLogs: 0, rejectedLegs: 1 });
    expect(logger.provenanceLines()).toHaveLength(1);

    // Window over: the next chunk carries the held rejection, as cumulative totals.
    now = PROVENANCE_LOG_EVERY_MS + 1;
    await chunkTo(170);
    expect(logger.provenanceLines()).toHaveLength(2);
    expect(logger.provenanceLines()[1]).toEqual({
      foreignEmitterLogs: 1,
      rejectedLegs: 1,
      selfTradeLegs: 0,
      sampleForeignEmitterTx: "0xforged",
      sampleRejectedLegTx: "0xunproven",
    });

    // Nothing new since: quiet however long it has been.
    now = 10 * PROVENANCE_LOG_EVERY_MS;
    await chunkTo(180);
    expect(logger.provenanceLines()).toHaveLength(2);
    expect(await env.explorer.nftMarket.saleCount()).toBe(0);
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

describe("NftSaleNormalizer sale valuation", () => {
  /** The native/USD rate in force at 2026-10-07 13:39:32Z, the block of the 17 USDG sample. */
  const ETH_USD = 2552.0928276497702;

  /** A Seaport listing paid in `amount` raw units of the ERC-20 `token`. */
  function erc20ListingData(token: string, amount: bigint): string {
    return orderData({
      recipient: BUYER,
      offer: [erc721()],
      consideration: [received(1n, token, 0n, amount, SELLER)],
    });
  }

  async function indexToken(env: ReturnType<typeof makeEnv>, address: string, decimals: number) {
    await env.repos.tokens.upsert({
      address,
      symbol: "TKN",
      name: "Token",
      decimals,
      totalSupply: "0",
      firstSeenBlock: 1,
    });
  }

  /**
   * A rate source that records every ratesAt call. It also answers
   * PriceService.tokenPriceNative, the route walk, with the absurd price the
   * walk produced on 2026-10-07, and records any call to it: the normalizer
   * must never make one.
   */
  function spyRates(rate: (ts: number) => number | null) {
    const asked: number[][] = [];
    const routeWalk: string[] = [];
    const rates = {
      ratesAt: async (ts: readonly number[]) => {
        asked.push([...ts]);
        return new Map(ts.map((t): [number, number | null] => [t, rate(t)]));
      },
      tokenPriceNative: async (token: string) => {
        routeWalk.push(token);
        return 380_222;
      },
    };
    return { rates, asked, routeWalk };
  }

  it("values a USDG sale at the native/USD rate in force at its block: 17 USDG is 17 / ethUsd native", async () => {
    // The 2026-10-07 sample 0x0045…dec9 (block 82,514,224): 17 USDG for one
    // ERC-721, which the route walk stored as 6,463,786.30 native.
    expect(KNOWN_STABLECOIN_ADDRESSES).toContain(USDG);
    const env = makeEnv();
    await seedWatermarks(env, 100, 200);
    await indexToken(env, USDG, 6);
    await env.explorer.logs.insertMany([log({ data: erc20ListingData(USDG, 17_000_000n) })]);
    await env.explorer.nft.upsertTransfers([transfer({})]);
    const spy = spyRates((t) => (t === 1_000 ? ETH_USD : null));
    await makeNormalizer(env, { rates: spy.rates }).runOnce();
    const sales = await env.explorer.nftMarket.salesByContract(NFT, 10);
    expect(sales).toHaveLength(1);
    expect(sales[0]).toMatchObject({ venue: "seaport", currency: USDG, priceRaw: "17000000" });
    expect(sales[0].priceNative).toBe(17 / ETH_USD);
    expect(sales[0].priceNative).toBeCloseTo(0.006661, 6);
    expect(spy.asked).toEqual([[1_000]]);
    expect(spy.routeWalk).toEqual([]);
  });

  it("keeps a sale in any other ERC-20 unpriced and reads no rate for it", async () => {
    const env = makeEnv();
    await seedWatermarks(env, 100, 200);
    await indexToken(env, MEME, 18);
    await env.explorer.logs.insertMany([log({ data: erc20ListingData(MEME, 33_333n * ETH) })]);
    await env.explorer.nft.upsertTransfers([transfer({})]);
    const spy = spyRates(() => ETH_USD);
    await makeNormalizer(env, { rates: spy.rates }).runOnce();
    const sales = await env.explorer.nftMarket.salesByContract(NFT, 10);
    expect(sales).toHaveLength(1);
    expect(sales[0]).toMatchObject({
      venue: "seaport",
      currency: MEME,
      priceRaw: (33_333n * ETH).toString(),
      priceNative: null,
    });
    expect(spy.asked).toEqual([]);
    expect(spy.routeWalk).toEqual([]);
  });

  it("stores a USDG sale unpriced when no rate was in force at its block", async () => {
    const env = makeEnv();
    await seedWatermarks(env, 100, 200);
    await indexToken(env, USDG, 6);
    await env.explorer.logs.insertMany([log({ data: erc20ListingData(USDG, 17_000_000n) })]);
    await env.explorer.nft.upsertTransfers([transfer({})]);
    const spy = spyRates(() => null);
    await makeNormalizer(env, { rates: spy.rates }).runOnce();
    const sales = await env.explorer.nftMarket.salesByContract(NFT, 10);
    expect(sales).toHaveLength(1);
    expect(sales[0]).toMatchObject({ currency: USDG, priceRaw: "17000000", priceNative: null });
    expect(spy.routeWalk).toEqual([]);
  });

  it("stores a USDG sale unpriced while its decimals are not indexed, never at an assumed 18", async () => {
    const env = makeEnv();
    await seedWatermarks(env, 100, 120);
    await env.explorer.logs.insertMany([log({ data: erc20ListingData(USDG, 17_000_000n) })]);
    await env.explorer.nft.upsertTransfers([transfer({})]);
    const norm = makeNormalizer(env, { rates: spyRates(() => ETH_USD).rates });
    await norm.runOnce();
    expect((await env.explorer.nftMarket.salesByContract(NFT, 10))[0]).toMatchObject({ priceNative: null });

    // The miss was not cached: once the token is indexed, the next sale is valued.
    await indexToken(env, USDG, 6);
    await env.explorer.meta.setNumber(META_EXPLORER_LAST_BLOCK, 200);
    await env.explorer.logs.insertMany([
      log({ txHash: "0xt2", blockNumber: 150, ts: 1_500, data: erc20ListingData(USDG, 17_000_000n) }),
    ]);
    await env.explorer.nft.upsertTransfers([transfer({ txHash: "0xt2", blockNumber: 150, ts: 1_500 })]);
    await norm.runOnce();
    const byTx = new Map((await env.explorer.nftMarket.salesByContract(NFT, 10)).map((s) => [s.txHash, s]));
    expect(byTx.get("0xt1")?.priceNative).toBeNull();
    expect(byTx.get("0xt2")?.priceNative).toBe(17 / ETH_USD);
  });

  it("values a STABLECOIN_ADDRESSES stablecoin at its own indexed decimals", async () => {
    const configured = "0xdDdDdDdDdDdDdDdDdDdDdDdDdDdDdDdDdDdDdDdD";
    const env = makeEnv();
    await seedWatermarks(env, 100, 200);
    await indexToken(env, configured.toLowerCase(), 18);
    await env.explorer.logs.insertMany([log({ data: erc20ListingData(configured, 25n * ETH) })]);
    await env.explorer.nft.upsertTransfers([transfer({})]);
    await makeNormalizer(env, { rates: spyRates(() => 2_500).rates, stablecoins: [configured] }).runOnce();
    const sales = await env.explorer.nftMarket.salesByContract(NFT, 10);
    expect(sales[0]).toMatchObject({ currency: configured.toLowerCase(), priceNative: 0.01 });
  });

  it("leaves native and WETH sales 1:1 and reads no rate for them", async () => {
    const env = makeEnv();
    await seedWatermarks(env, 100, 200);
    await env.explorer.logs.insertMany([
      log({ data: seaportListingData(BUYER, SELLER, 2n * ETH) }),
      log({ txHash: "0xt2", topic1: topic(BUYER), data: seaportBidData(SELLER, BUYER, 3n * ETH) }),
    ]);
    await env.explorer.nft.upsertTransfers([transfer({}), transfer({ txHash: "0xt2" })]);
    const spy = spyRates(() => ETH_USD);
    await makeNormalizer(env, { rates: spy.rates }).runOnce();
    const byTx = new Map((await env.explorer.nftMarket.salesByContract(NFT, 10)).map((s) => [s.txHash, s]));
    expect(byTx.get("0xt1")).toMatchObject({ currency: null, priceNative: 2 });
    expect(byTx.get("0xt2")).toMatchObject({ currency: WETH, priceNative: 3 });
    expect(spy.asked).toEqual([]);
    expect(spy.routeWalk).toEqual([]);
  });

  it("reads one chunk's stablecoin rates in a single call and values each sale at its own block", async () => {
    const env = makeEnv();
    await seedWatermarks(env, 100, 200);
    await indexToken(env, USDG, 6);
    await env.explorer.logs.insertMany([
      log({ data: erc20ListingData(USDG, 17_000_000n) }),
      log({ txHash: "0xt2", blockNumber: 106, ts: 1_060, data: erc20ListingData(USDG, 26_000_000n) }),
    ]);
    await env.explorer.nft.upsertTransfers([
      transfer({}),
      transfer({ txHash: "0xt2", blockNumber: 106, ts: 1_060 }),
    ]);
    const spy = spyRates((t) => (t === 1_000 ? 2_500 : 2_600));
    await makeNormalizer(env, { rates: spy.rates }).runOnce();
    const byTx = new Map((await env.explorer.nftMarket.salesByContract(NFT, 10)).map((s) => [s.txHash, s]));
    expect(byTx.get("0xt1")?.priceNative).toBe(17 / 2_500);
    expect(byTx.get("0xt2")?.priceNative).toBe(26 / 2_600);
    expect(spy.asked).toEqual([[1_000, 1_060]]);
    expect(spy.routeWalk).toEqual([]);
  });

  /* ---- review finding valuation-2: the reference trades are the DEX's, stored after the explorer's block ---- */

  /** The reference pool's trades as the DEX has stored them, read through the real HistoricalNativeUsd. */
  function dexStore() {
    const stored: { ts: number; price: number; block: number; logIndex: number }[] = [];
    const rates = new HistoricalNativeUsd({
      referencePool: async () => "0xbac3aa3b91584a53a579b3c999a56756e954e592",
      swaps: {
        priceTrail: async (_pair, span, opts) => [
          ...stored.filter((r) => r.ts >= span.lookbackFromTs && r.ts < span.fromTs).slice(-opts.before),
          ...stored.filter((r) => r.ts >= span.fromTs && r.ts <= span.toTs).slice(0, opts.limit),
        ],
      },
    });
    /** A trade every 10 s over [fromTs, toTs] at `usd` per ETH. */
    const store = (fromTs: number, toTs: number, usd: number) => {
      for (let ts = fromTs; ts <= toTs; ts += 10) stored.push({ ts, price: 1 / usd, block: ts / 10, logIndex: 0 });
    };
    return { rates, store };
  }

  /** Native sale 0xn1 at block 150, USDG 0xu1 at 220 (ts 2,200), native 0xn2 at 250; a block is ts / 10. */
  async function threeSales(env: ReturnType<typeof makeEnv>) {
    await indexToken(env, USDG, 6);
    await env.explorer.logs.insertMany([
      log({ txHash: "0xn1", blockNumber: 150, ts: 1_500, data: seaportListingData(BUYER, SELLER, ETH) }),
      log({ txHash: "0xu1", blockNumber: 220, ts: 2_200, data: erc20ListingData(USDG, 17_000_000n) }),
      log({ txHash: "0xn2", blockNumber: 250, ts: 2_500, data: seaportListingData(BUYER, SELLER, 2n * ETH) }),
    ]);
    await env.explorer.nft.upsertTransfers([
      transfer({ txHash: "0xn1", blockNumber: 150, ts: 1_500 }),
      transfer({ txHash: "0xu1", blockNumber: 220, ts: 2_200 }),
      transfer({ txHash: "0xn2", blockNumber: 250, ts: 2_500 }),
    ]);
  }

  const salesByTx = async (env: ReturnType<typeof makeEnv>) =>
    new Map((await env.explorer.nftMarket.salesByContract(NFT, 10)).map((s) => [s.txHash, s]));

  it("waits at a USDG sale until the DEX has stored its block, then values it from that block's trades", async () => {
    const env = makeEnv();
    await seedWatermarks(env, 100, 300);
    await threeSales(env);
    // The DEX has stored the reference trades through block 100 (ts 1,000):
    // twenty minutes before the USDG sale, so none falls within its 900 s.
    const dex = dexStore();
    dex.store(0, 1_000, 2_500);
    let dexLast = 100;
    const market = env.explorer.nftMarket as { logsByTopicsInRange: (...a: never[]) => Promise<StoredLog[]> };
    const readLogs = market.logsByTopicsInRange.bind(market);
    let logReads = 0;
    market.logsByTopicsInRange = async (...a: never[]) => {
      logReads += 1;
      return readLogs(...a);
    };
    const norm = makeNormalizer(env, { rates: dex.rates, dexWatermark: async () => dexLast });

    expect(await norm.runOnce()).toBe(true);
    // Everything before the USDG sale is in; the sale, and the tape after it, wait.
    expect(await env.explorer.meta.getNumber(META_NFT_SALES_BLOCK)).toBe(219);
    expect([...(await salesByTx(env)).keys()]).toEqual(["0xn1"]);
    const readsWhileWaiting = logReads;
    expect(await norm.runOnce()).toBe(false);
    expect(logReads).toBe(readsWhileWaiting); // waiting re-reads nothing

    // The DEX stores the stretch, with ETH at 2,600 by then, and passes the sale's block.
    dex.store(1_010, 3_000, 2_600);
    dexLast = 260;
    expect(await norm.runOnce()).toBe(true);
    expect(await env.explorer.meta.getNumber(META_NFT_SALES_BLOCK)).toBe(300);
    const sales = await salesByTx(env);
    const rate = (await dex.rates.ratesAt([2_200])).get(2_200);
    expect(rate).toBeCloseTo(2_600, 9);
    expect(sales.get("0xu1")?.priceNative).toBe(17 / rate!);
    expect(sales.get("0xn2")?.priceNative).toBe(2);
  });

  it("does not wait for a DEX tail too far behind to store the block itself, and says so once", async () => {
    const env = makeEnv();
    const ahead = STABLE_RATE_WAIT_MAX_LAG_BLOCKS + 1;
    await seedWatermarks(env, 100, 100 + ahead);
    await threeSales(env);
    const dex = dexStore();
    dex.store(0, 1_000, 2_500);
    let dexLast = 100;
    const logger = new CapturingLogger();
    const norm = makeNormalizer(env, { rates: dex.rates, dexWatermark: async () => dexLast, logger });

    while (await norm.runOnce()) {
      /* drain */
    }
    expect(await env.explorer.meta.getNumber(META_NFT_SALES_BLOCK)).toBe(100 + ahead);
    const sales = await salesByTx(env);
    expect([...sales.keys()].sort()).toEqual(["0xn1", "0xn2", "0xu1"]);
    // No trade the DEX has stored within 900 s: unpriced, for the repair script to re-value.
    expect(sales.get("0xu1")?.priceNative).toBeNull();
    const warned = logger.lines.filter((l) => l.level === "warn" && l.message.startsWith("DEX tail too far behind"));
    expect(warned).toHaveLength(1);
    expect(warned[0].meta).toMatchObject({ dexLastBlock: 100, behind: ahead });

    // Back within reach: the next USDG sale past the watermark waits again.
    dexLast = 100 + ahead - 100;
    const blk = 100 + ahead + 50;
    await env.explorer.meta.setNumber(META_EXPLORER_LAST_BLOCK, blk + 10);
    await env.explorer.logs.insertMany([
      log({ txHash: "0xu2", blockNumber: blk, ts: blk * 10, data: erc20ListingData(USDG, 17_000_000n) }),
    ]);
    await env.explorer.nft.upsertTransfers([transfer({ txHash: "0xu2", blockNumber: blk, ts: blk * 10 })]);
    expect(await norm.runOnce()).toBe(true);
    expect(await env.explorer.meta.getNumber(META_NFT_SALES_BLOCK)).toBe(blk - 1);
    expect(await norm.runOnce()).toBe(false);
    expect(logger.lines.filter((l) => l.message.startsWith("DEX tail back within reach"))).toHaveLength(1);
  });

  it("never waits for the DEX for a native or WETH sale, and reads its watermark only for a stablecoin sale", async () => {
    const env = makeEnv();
    await seedWatermarks(env, 100, 300);
    await env.explorer.logs.insertMany([
      log({ blockNumber: 220, ts: 2_200, data: seaportListingData(BUYER, SELLER, ETH) }),
      log({ txHash: "0xt2", blockNumber: 230, ts: 2_300, topic1: topic(BUYER), data: seaportBidData(SELLER, BUYER, ETH) }),
    ]);
    await env.explorer.nft.upsertTransfers([
      transfer({ blockNumber: 220, ts: 2_200 }),
      transfer({ txHash: "0xt2", blockNumber: 230, ts: 2_300 }),
    ]);
    let watermarkReads = 0;
    const norm = makeNormalizer(env, {
      dexWatermark: async () => {
        watermarkReads += 1;
        return 100;
      },
    });
    expect(await norm.runOnce()).toBe(true);
    expect(await env.explorer.meta.getNumber(META_NFT_SALES_BLOCK)).toBe(300);
    expect(await env.explorer.nftMarket.saleCount()).toBe(2);
    expect(watermarkReads).toBe(0);
  });

  it("stops waiting short of where LogPoller would skip the block to GapReplayer", () => {
    // The DEX tail skips ahead once its cursor is MAX_LIVE_CATCHUP_BLOCKS behind
    // head - CONFIRMATIONS (40 by default): past that, its own tail will not store the block.
    expect(STABLE_RATE_WAIT_MAX_LAG_BLOCKS).toBeGreaterThan(MAX_LIVE_CATCHUP_BLOCKS + 40);
  });
});

describe("stableToNative", () => {
  it("is the dollar amount at the token's decimals over the rate, and null on an unusable input", () => {
    expect(stableToNative("17000000", 6, 2_500)).toBe(17 / 2_500);
    expect(stableToNative("0", 6, 2_500)).toBe(0);
    expect(stableToNative("17000000", 6, 0)).toBeNull();
    expect(stableToNative("17000000", 6, Number.NaN)).toBeNull();
    expect(stableToNative("not-a-number", 6, 2_500)).toBeNull();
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

describe("NftSaleNormalizer shutdown", () => {
  /**
   * 2026-10-07 22:30Z: the box explorer logged "Cannot use a pool after
   * calling end on the pool" from [nft-sales] on every restart: the chunk in
   * flight ran on into the closed pool. stop() now waits for it, and the
   * watermark still moves only when the chunk landed.
   */
  const POOL_CLOSED = "Cannot use a pool after calling end on the pool";
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function gate(): { promise: Promise<void>; open: () => void } {
    let open!: () => void;
    const promise = new Promise<void>((resolve) => (open = resolve));
    return { promise, open };
  }

  async function setup() {
    const env = makeEnv();
    await env.explorer.meta.setNumber(META_EXPLORER_LAST_BLOCK, 200);
    await env.explorer.meta.setNumber(META_NFT_SALES_BLOCK, 100);
    const pool = { closed: false };
    const entered = gate();
    const release = gate();
    const closable = <T extends object>(repo: T, hold?: string): T =>
      new Proxy(repo, {
        get(target, prop, receiver) {
          const value: unknown = Reflect.get(target, prop, receiver);
          if (typeof value !== "function") return value;
          return async (...args: unknown[]) => {
            if (prop === hold) {
              entered.open();
              await release.promise;
            }
            if (pool.closed) throw new Error(POOL_CLOSED);
            return (value as (...a: unknown[]) => unknown).apply(target, args);
          };
        },
      });
    const explorer: IExplorerRepositories = {
      ...env.explorer,
      nftMarket: closable(env.explorer.nftMarket, "insertSales"),
      meta: closable(env.explorer.meta),
    };
    const logger = new RecordingLogger();
    const normalizer = new NftSaleNormalizer(
      explorer,
      NO_RATES,
      env.repos.tokens,
      { enabled: true, chunkBlocks: 1_000, pauseMs: 0, idleMs: 60_000, wrappedNative: WETH, stablecoins: [] },
      logger,
    );
    return { env, normalizer, pool, entered, release, logger };
  }

  it("stop() waits for the chunk in flight: it lands with its watermark before stop resolves", async () => {
    const { env, normalizer, entered, release, logger } = await setup();
    await normalizer.start();
    await vi.advanceTimersByTimeAsync(15_000); // the staggered first round
    await entered.promise;

    let stopped = false;
    const stopping = normalizer.stop().then(() => (stopped = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);

    release.open();
    await stopping;
    expect(await env.explorer.meta.getNumber(META_NFT_SALES_BLOCK)).toBe(200);
    expect(logger.at("error")).toEqual([]);
    expect(logger.at("warn")).toEqual([]);
  });

  it("a chunk cut off by the closed pool keeps its watermark and is a quiet stop", async () => {
    const { env, normalizer, pool, entered, release, logger } = await setup();
    await normalizer.start();
    await vi.advanceTimersByTimeAsync(15_000);
    await entered.promise;

    const stopping = normalizer.stop();
    pool.closed = true; // the drain budget ran out with the chunk still running
    release.open();
    await stopping;

    expect(await env.explorer.meta.getNumber(META_NFT_SALES_BLOCK)).toBe(100);
    expect(logger.at("error")).toEqual([]);
    expect(logger.at("info").filter((l) => l.meta?.stopping === true).map((l) => l.message)).toEqual([
      "NFT sale normalizer chunk failed",
    ]);
  });
});
