import { describe, expect, it } from "vitest";

import { fakeClient, makeEnv } from "../test/kit";
import type { NftCollectionWindowStats, StoredNftCollection, StoredNftSale } from "../types";
import {
  ExplorerService,
  NFT_MARKET_MIN_LIFETIME_SALES,
  parseSaleCursor,
} from "./ExplorerService";
import { LabelService } from "./LabelService";

const NFT_A = "0xaaa0000000000000000000000000000000000001";
const NFT_B = "0xaaa0000000000000000000000000000000000002";
const NFT_C = "0xaaa0000000000000000000000000000000000003";

function collection(over: Partial<StoredNftCollection> & { contract: string }): StoredNftCollection {
  return {
    name: null,
    symbol: null,
    standard: "erc721",
    holderCount: 10,
    lifetimeSales: 100,
    firstSaleTs: 1,
    lastActivityTs: 2,
    updatedTs: 3,
    coverImage: null,
    ...over,
  };
}

function stats(
  over: Partial<NftCollectionWindowStats> & { contract: string },
): NftCollectionWindowStats {
  return {
    windowSec: 86_400,
    saleCount: 1,
    volumeNative: 1,
    ammCount: 0,
    ammVolumeNative: 0,
    uniqueBuyers: 1,
    uniqueSellers: 1,
    medianNative: 1,
    floorNative: null,
    floorSource: null,
    holders: 10,
    top10Share: 0.5,
    washScore: 0,
    washReasons: "[]",
    computedTs: 100,
    ...over,
  };
}

let seq = 0;
function tapeSale(over: Partial<StoredNftSale>): StoredNftSale {
  seq += 1;
  return {
    txHash: `0xt${seq}`,
    logIndex: 0,
    fillIndex: 0,
    blockNumber: seq,
    ts: seq,
    contract: NFT_A,
    tokenId: String(seq),
    standard: "erc721",
    amount: "1",
    buyer: "0x1111111111111111111111111111111111111111",
    seller: "0x2222222222222222222222222222222222222222",
    venue: "seaport",
    kind: "sale",
    currency: null,
    priceRaw: "0",
    priceNative: 1,
    ...over,
  };
}

async function setup(opts?: { nftMarket?: boolean }) {
  const env = makeEnv();
  const client = fakeClient({ head: 100 });
  const labels = new LabelService(env.explorer, env.repos.tokens, env.repos.pairs, env.repos.launches, 4663);
  const service = new ExplorerService(
    env.explorer,
    env.repos.tokens,
    env.repos.pairs,
    env.repos.launches,
    labels,
    client,
    {
      chainId: 4663,
      nativeSymbol: "ETH",
      maxGraphNodes: 50,
      flags: { explorer: true, nft: true, nftMarket: opts?.nftMarket ?? true },
    },
    env.logger,
  );
  return { env, service };
}

describe("ExplorerService NFT market", () => {
  it("serves the leaderboard sorted by the requested key (default unique_buyers)", async () => {
    const { env, service } = await setup();
    const market = env.explorer.nftMarket;
    await market.upsertCollection(collection({ contract: NFT_A, name: "Alpha" }));
    await market.upsertCollection(collection({ contract: NFT_B, name: "Beta" }));
    await market.upsertCollection(collection({ contract: NFT_C, name: "Gamma" }));
    await market.upsertCollectionStats([
      stats({ contract: NFT_A, uniqueBuyers: 5, volumeNative: 100 }),
      stats({ contract: NFT_B, uniqueBuyers: 50, volumeNative: 10 }),
      stats({ contract: NFT_C, uniqueBuyers: 20, volumeNative: 1 }),
    ]);

    const byBuyers = await service.nftMarketCollections({
      windowSec: 86_400,
      sort: "unique_buyers",
      limit: 50,
      all: false,
    });
    expect(byBuyers.enabled).toBe(true);
    expect(byBuyers.items.map((i) => i.contract)).toEqual([NFT_B, NFT_C, NFT_A]);
    // floorSource ALWAYS rides next to the floor in the DTO.
    expect(byBuyers.items[0].window).toHaveProperty("floorNative");
    expect(byBuyers.items[0].window).toHaveProperty("floorSource");

    const byVolume = await service.nftMarketCollections({
      windowSec: 86_400,
      sort: "volume_native",
      limit: 50,
      all: false,
    });
    expect(byVolume.items.map((i) => i.contract)).toEqual([NFT_A, NFT_B, NFT_C]);
  });

  it("hides collections under the lifetime-sales floor unless ?all=1", async () => {
    const { env, service } = await setup();
    const market = env.explorer.nftMarket;
    await market.upsertCollection(collection({ contract: NFT_A, lifetimeSales: 100 }));
    await market.upsertCollection(
      collection({ contract: NFT_B, lifetimeSales: NFT_MARKET_MIN_LIFETIME_SALES - 1 }),
    );
    await market.upsertCollectionStats([
      stats({ contract: NFT_A }),
      stats({ contract: NFT_B }),
    ]);

    const gated = await service.nftMarketCollections({
      windowSec: 86_400,
      sort: "unique_buyers",
      limit: 50,
      all: false,
    });
    expect(gated.items.map((i) => i.contract)).toEqual([NFT_A]);

    const all = await service.nftMarketCollections({
      windowSec: 86_400,
      sort: "unique_buyers",
      limit: 50,
      all: true,
    });
    expect(all.items.map((i) => i.contract).sort()).toEqual([NFT_A, NFT_B]);
  });

  it("serves collection detail with all windows, venues seen and wash detail", async () => {
    const { env, service } = await setup();
    const market = env.explorer.nftMarket;
    await market.upsertCollection(collection({ contract: NFT_A, name: "Alpha", symbol: "ALPHA" }));
    await market.upsertCollectionStats([
      stats({ contract: NFT_A, windowSec: 3_600 }),
      stats({
        contract: NFT_A,
        windowSec: 86_400,
        washScore: 0.9,
        washReasons: '["self_trade"]',
        floorNative: 0.5,
        floorSource: "listing",
      }),
    ]);
    await market.insertSales([
      tapeSale({ venue: "seaport" }),
      tapeSale({ venue: "unattributed" }),
    ]);

    const detail = await service.nftMarketCollection(NFT_A);
    expect(detail).not.toBeNull();
    expect(detail!.name).toBe("Alpha");
    expect(detail!.windows.map((w) => w.windowSec)).toEqual([3_600, 86_400]);
    const day = detail!.windows.find((w) => w.windowSec === 86_400)!;
    expect(day.floorNative).toBe(0.5);
    expect(day.floorSource).toBe("listing");
    expect(day.washReasons).toEqual(["self_trade"]);
    expect(detail!.wash.find((w) => w.windowSec === 86_400)).toEqual({
      windowSec: 86_400,
      score: 0.9,
      reasons: ["self_trade"],
    });
    expect(detail!.venues.map((v) => v.venue).sort()).toEqual(["seaport", "unattributed"]);
    expect(await service.nftMarketCollection(NFT_C)).toBeNull();
  });

  it("pages the tape with the composite block:log:fill cursor", async () => {
    const { env, service } = await setup();
    await env.explorer.nftMarket.insertSales([
      tapeSale({ txHash: "0xa", blockNumber: 10, logIndex: 1, fillIndex: 0 }),
      tapeSale({ txHash: "0xa", blockNumber: 10, logIndex: 1, fillIndex: 1 }),
      tapeSale({ txHash: "0xb", blockNumber: 11, logIndex: 0, fillIndex: 0 }),
    ]);

    const page1 = await service.nftMarketTape(NFT_A, 2);
    expect(page1.items).toHaveLength(2);
    expect(page1.items[0].txHash).toBe("0xb");
    expect(page1.nextCursor).toBe("10:1:1");

    const page2 = await service.nftMarketTape(NFT_A, 2, page1.nextCursor);
    expect(page2.items).toHaveLength(1);
    expect(page2.items[0].fillIndex).toBe(0);
    expect(page2.nextCursor).toBeUndefined();
  });

  it("is dark when the nftMarket flag is off", async () => {
    const { env, service } = await setup({ nftMarket: false });
    await env.explorer.nftMarket.upsertCollection(collection({ contract: NFT_A }));
    await env.explorer.nftMarket.upsertCollectionStats([stats({ contract: NFT_A })]);

    const list = await service.nftMarketCollections({
      windowSec: 86_400,
      sort: "unique_buyers",
      limit: 50,
      all: false,
    });
    expect(list).toMatchObject({ enabled: false, items: [] });
    expect(await service.nftMarketCollection(NFT_A)).toBeNull();
    expect(await service.nftMarketTape(NFT_A, 10)).toEqual({ items: [], nextCursor: undefined });
  });
});

describe("parseSaleCursor", () => {
  it("parses the composite and rejects garbage as first-page", () => {
    expect(parseSaleCursor("10:1:2")).toEqual({ block: 10, logIndex: 1, fillIndex: 2 });
    expect(parseSaleCursor(undefined)).toBeUndefined();
    expect(parseSaleCursor("10:1")).toBeUndefined();
    expect(parseSaleCursor("abc")).toBeUndefined();
    expect(parseSaleCursor("-1:0:0")).toBeUndefined();
  });
});
