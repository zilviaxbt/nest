import { describe, expect, it, vi } from "vitest";

import { makeEnv } from "../test/kit";
import type { StoredLog, StoredNftTransfer } from "../types";
import { META_EXPLORER_LAST_BLOCK } from "../indexers/core/CoreIndexer";
import { META_NFT_SALES_BLOCK, NftSaleNormalizer } from "./NftSaleNormalizer";

/*
 * No registered decoder returns `needs-item-join` yet (Seaport's events always
 * carry their items), so this file swaps in a stub venue whose events carry no
 * items and name their parties in topic1 (buyer) and topic2 (seller).
 */
const STUB = vi.hoisted(() => ({
  topic: "0x" + "fe".repeat(32),
  emitter: "0x" + "ee".repeat(20),
}));

vi.mock("./venueRegistry", async (importOriginal) => {
  const real = await importOriginal<typeof import("./venueRegistry")>();
  const party = (t: string | null): string | null => (t ? "0x" + t.slice(26) : null);
  const venue = {
    slug: "stub-item-join",
    name: "Stub item join",
    fillTopics: [STUB.topic],
    decoder: (log: StoredLog) => ({
      kind: "needs-item-join" as const,
      buyer: party(log.topic1),
      seller: party(log.topic2),
      priced: true,
      currency: null,
      priceRaw: "1000",
    }),
    settlementContracts: [STUB.emitter],
    listingClass: "onchain" as const,
    checkoutTier: 0,
  };
  return {
    ...real,
    allFillTopics: () => [STUB.topic],
    venueByFillTopic: (t: string) => (t === STUB.topic ? venue : undefined),
  };
});

const ZERO = "0x0000000000000000000000000000000000000000";
const SELLER = "0x1111111111111111111111111111111111111111";
const BUYER = "0x2222222222222222222222222222222222222222";
const OTHER = "0x9999999999999999999999999999999999999999";
const NFT = "0x4444444444444444444444444444444444444444";

const topicOf = (address: string): string => "0x" + address.slice(2).padStart(64, "0");

function itemLessFill(parties: { buyer: string; seller: string }): StoredLog {
  return {
    txHash: "0xt1",
    logIndex: 0,
    blockNumber: 100,
    ts: 1_000,
    address: STUB.emitter,
    topic0: STUB.topic,
    topic1: topicOf(parties.buyer),
    topic2: topicOf(parties.seller),
    topic3: null,
    data: "0x",
    eventName: null,
    decoded: null,
    decoder: null,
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

async function normalizeOneChunk(env: ReturnType<typeof makeEnv>): Promise<void> {
  await env.explorer.meta.setNumber(META_EXPLORER_LAST_BLOCK, 200);
  await env.explorer.meta.setNumber(META_NFT_SALES_BLOCK, 99);
  const norm = new NftSaleNormalizer(
    env.explorer,
    { ratesAt: async (ts) => new Map(ts.map((t): [number, number | null] => [t, null])) },
    env.repos.tokens,
    { enabled: true, chunkBlocks: 1_000, pauseMs: 0, idleMs: 0, wrappedNative: "", stablecoins: [] },
    env.logger,
  );
  expect(await norm.runOnce()).toBe(true);
}

describe("NftSaleNormalizer item-less venue events (needs-item-join)", () => {
  it("joins only the transfers that agree with a known seller and reads a zero buyer as unknown", async () => {
    const env = makeEnv();
    await env.explorer.logs.insertMany([itemLessFill({ buyer: ZERO, seller: SELLER })]);
    await env.explorer.nft.upsertTransfers([
      transfer({ logIndex: 1, tokenId: "1" }),
      // Another holder's token moving in the same tx is not part of this fill.
      transfer({ logIndex: 2, tokenId: "2", from: OTHER }),
    ]);
    await normalizeOneChunk(env);
    const sales = await env.explorer.nftMarket.salesByContract(NFT, 10);
    expect(sales).toHaveLength(1);
    expect(sales[0]).toMatchObject({
      venue: "stub-item-join",
      tokenId: "1",
      seller: SELLER,
      buyer: BUYER, // patched from the joined transfer, as provenLeg patches zeroes
      priceRaw: "1000", // the whole payment on the one agreeing leg
    });
  });

  it("writes nothing when no same-tx transfer agrees with the event's known parties", async () => {
    const env = makeEnv();
    await env.explorer.logs.insertMany([itemLessFill({ buyer: OTHER, seller: SELLER })]);
    await env.explorer.nft.upsertTransfers([transfer({})]);
    await normalizeOneChunk(env);
    expect(await env.explorer.nftMarket.saleCount()).toBe(0);
  });
});
