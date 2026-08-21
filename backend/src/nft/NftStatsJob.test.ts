import { describe, expect, it } from "vitest";

import { makeEnv } from "../test/kit";
import type { StoredNftSale, StoredNftTransfer } from "../types";
import { detectWash, NftStatsJob, NFT_STATS_WINDOWS } from "./NftStatsJob";

const ZERO = "0x0000000000000000000000000000000000000000";
const A = "0x1111111111111111111111111111111111111111";
const B = "0x2222222222222222222222222222222222222222";
const C = "0x3333333333333333333333333333333333333333";
const D = "0x4c00000000000000000000000000000000000000";
const NFT = "0x4444444444444444444444444444444444444444";
const NOW = 1_000_000;

let saleSeq = 0;
function sale(over: Partial<StoredNftSale>): StoredNftSale {
  saleSeq += 1;
  return {
    txHash: `0xs${saleSeq}`,
    logIndex: 0,
    fillIndex: 0,
    blockNumber: saleSeq,
    ts: NOW - 100,
    contract: NFT,
    tokenId: String(saleSeq),
    standard: "erc721",
    amount: "1",
    buyer: B,
    seller: A,
    venue: "seaport",
    kind: "sale",
    currency: null,
    priceRaw: "0",
    priceNative: 1,
    ...over,
  };
}

function ownership(tokenId: string, owner: string, block: number): StoredNftTransfer {
  return {
    txHash: `0xo${tokenId}`,
    logIndex: 0,
    blockNumber: block,
    ts: block,
    contract: NFT,
    tokenId,
    from: ZERO,
    to: owner,
  };
}

function makeJob(env: ReturnType<typeof makeEnv>) {
  return new NftStatsJob(
    env.explorer,
    env.repos.tokens,
    undefined, // no chain client — meta resolution stays fail-soft
    { enabled: true, tickMs: 60_000, fullRecomputeMs: 0, metaBatch: 5, washSaleCap: 1_000 },
    env.logger,
  );
}

describe("NftStatsJob", () => {
  it("reports the MEDIAN, not the mean, and computes window aggregates", async () => {
    const env = makeEnv();
    // Prices 1, 1, 1, 100: mean 25.75 — the median (1) is the honest figure.
    await env.explorer.nftMarket.insertSales([
      sale({ priceNative: 1, buyer: B, seller: A }),
      sale({ priceNative: 1, buyer: C, seller: A }),
      sale({ priceNative: 1, buyer: D, seller: B }),
      sale({ priceNative: 100, buyer: C, seller: D }),
      // AMM swap in the same window: aggregated separately, never blended.
      sale({ priceNative: 7, kind: "amm_swap" }),
      // Mint: excluded from both populations.
      sale({ priceNative: 3, kind: "mint", seller: ZERO }),
    ]);
    const job = makeJob(env);
    await job.recompute(NFT, NOW);

    const windows = await env.explorer.nftMarket.statsForContract(NFT);
    expect(windows.map((w) => w.windowSec)).toEqual([...NFT_STATS_WINDOWS]);
    const day = windows.find((w) => w.windowSec === 86_400)!;
    expect(day.saleCount).toBe(4);
    expect(day.volumeNative).toBe(103);
    expect(day.medianNative).toBe(1); // median, not 25.75
    expect(day.uniqueBuyers).toBe(3); // B, C, D
    expect(day.uniqueSellers).toBe(3); // A, B, D
    expect(day.ammCount).toBe(1);
    expect(day.ammVolumeNative).toBe(7);
  });

  it("labels the floor by its source: listing beats last_sale beats nothing", async () => {
    const env = makeEnv();
    await env.explorer.nftMarket.insertSales([
      sale({ priceNative: 2, buyer: B, seller: A }),
      sale({ priceNative: 5, buyer: C, seller: A }),
    ]);
    const job = makeJob(env);

    // No listing → lowest priced sale in the window, labeled last_sale.
    await job.recompute(NFT, NOW);
    let day = (await env.explorer.nftMarket.statsForContract(NFT)).find(
      (w) => w.windowSec === 86_400,
    )!;
    expect(day.floorNative).toBe(2);
    expect(day.floorSource).toBe("last_sale");

    // An active listing takes precedence, labeled listing.
    env.db.db
      .prepare(
        `INSERT INTO nft_listings
           (venue, source_addr, contract, token_id, token_key, price_native, updated_ts)
         VALUES ('seaport', '0xfeed', @contract, '1', '1', 0.5, 1)`,
      )
      .run({ contract: NFT });
    await job.recompute(NFT, NOW);
    day = (await env.explorer.nftMarket.statsForContract(NFT)).find(
      (w) => w.windowSec === 86_400,
    )!;
    expect(day.floorNative).toBe(0.5);
    expect(day.floorSource).toBe("listing");
  });

  it("serves floor null WITH source null when there is no basis at all", async () => {
    const env = makeEnv();
    // One unpriced sale — the collection exists but nothing prices a floor.
    await env.explorer.nftMarket.insertSales([sale({ priceNative: null })]);
    const job = makeJob(env);
    await job.recompute(NFT, NOW);
    const day = (await env.explorer.nftMarket.statsForContract(NFT)).find(
      (w) => w.windowSec === 86_400,
    )!;
    expect(day.floorNative).toBeNull();
    expect(day.floorSource).toBeNull();
  });

  it("maintains the collection registry row (holders, lifetime sales, activity)", async () => {
    const env = makeEnv();
    await env.explorer.nft.upsertTransfers([
      ownership("1", A, 10),
      ownership("2", A, 11),
      ownership("3", B, 12),
    ]);
    await env.explorer.nftMarket.insertSales([
      sale({ ts: NOW - 50, priceNative: 1 }),
      sale({ ts: NOW - 10, priceNative: 2 }),
      sale({ ts: NOW - 5, kind: "mint", seller: ZERO }),
    ]);
    const job = makeJob(env);
    await job.tick(NOW);

    const col = await env.explorer.nftMarket.getCollection(NFT);
    expect(col).toBeDefined();
    expect(col!.holderCount).toBe(2); // A and B
    expect(col!.lifetimeSales).toBe(2); // mints never count as sales
    expect(col!.lastActivityTs).toBe(NOW - 5);
    expect(col!.firstSaleTs).toBe(NOW - 50);

    const day = (await env.explorer.nftMarket.statsForContract(NFT)).find(
      (w) => w.windowSec === 86_400,
    )!;
    expect(day.holders).toBe(2);
    // A holds 2 of 3 tracked tokens; top-10 covers everyone → share 1.
    expect(day.top10Share).toBe(1);
  });
});

describe("detectWash (v1 detectors — #3 common-funder deliberately absent)", () => {
  it("stays silent on clean organic sales", () => {
    const out = detectWash([
      sale({ buyer: B, seller: A, priceNative: 1.0, tokenId: "1" }),
      sale({ buyer: C, seller: A, priceNative: 1.1, tokenId: "2" }),
      sale({ buyer: D, seller: B, priceNative: 0.9, tokenId: "3" }),
    ]);
    expect(out.reasons).toEqual([]);
    expect(out.score).toBe(0);
  });

  it("#1 self-trade fires exactly, weight 0.9", () => {
    const out = detectWash([sale({ buyer: A, seller: A, tokenId: "1" })]);
    expect(out.reasons).toEqual(["self_trade"]);
    expect(out.score).toBeCloseTo(0.9);
  });

  it("#2 round-trip fires on same-pair-same-token both directions (with the inherent #5)", () => {
    // B buys token 1 from A, then sells it back to A: a round trip is BY
    // CONSTRUCTION also a provenance cycle (the token returned to A), so both
    // detectors fire and compose: 1 - (1-0.6)(1-0.5) = 0.8.
    const out = detectWash([
      sale({ buyer: B, seller: A, tokenId: "1", blockNumber: 1 }),
      sale({ buyer: A, seller: B, tokenId: "1", blockNumber: 2 }),
    ]);
    expect(out.reasons).toContain("round_trip");
    expect(out.reasons).toContain("provenance_cycle");
    expect(out.reasons).not.toContain("self_trade");
    expect(out.score).toBeCloseTo(1 - 0.4 * 0.5);
  });

  it("#4 off-tape price fires beyond 5x MAD from the window median", () => {
    const out = detectWash([
      sale({ buyer: B, seller: A, tokenId: "1", priceNative: 0.9 }),
      sale({ buyer: C, seller: A, tokenId: "2", priceNative: 0.95 }),
      sale({ buyer: D, seller: A, tokenId: "3", priceNative: 1.0 }),
      sale({ buyer: B, seller: C, tokenId: "4", priceNative: 1.05 }),
      sale({ buyer: C, seller: D, tokenId: "5", priceNative: 1.1 }),
      sale({ buyer: D, seller: B, tokenId: "6", priceNative: 50 }), // off tape
    ]);
    expect(out.reasons).toEqual(["off_tape_price"]);
    expect(out.score).toBeCloseTo(0.3);
  });

  it("#4 cannot fire when MAD is zero (uniform tape)", () => {
    const out = detectWash([
      sale({ buyer: B, seller: A, tokenId: "1", priceNative: 1 }),
      sale({ buyer: C, seller: A, tokenId: "2", priceNative: 1 }),
      sale({ buyer: D, seller: A, tokenId: "3", priceNative: 100 }),
    ]);
    // median 1, deviations [0, 0, 99] → MAD 0 → detector silent by design.
    expect(out.reasons).toEqual([]);
  });

  it("#5 provenance cycle fires when a token returns to a prior owner within 10 sales", () => {
    // A -> B -> C -> A: no pair trades both directions (no #2), but token 1
    // comes back to A, a prior owner, within 10 sales.
    const out = detectWash([
      sale({ buyer: B, seller: A, tokenId: "1", blockNumber: 1 }),
      sale({ buyer: C, seller: B, tokenId: "1", blockNumber: 2 }),
      sale({ buyer: A, seller: C, tokenId: "1", blockNumber: 3 }),
    ]);
    expect(out.reasons).toEqual(["provenance_cycle"]);
    expect(out.score).toBeCloseTo(0.5);
  });

  it("composes fired weights as 1 - Π(1 - w)", () => {
    // Self-trade (0.9) + round-trip (0.6) + cycle (0.5) in one tape.
    const out = detectWash([
      sale({ buyer: A, seller: A, tokenId: "9" }),
      sale({ buyer: B, seller: A, tokenId: "1", blockNumber: 1 }),
      sale({ buyer: A, seller: B, tokenId: "1", blockNumber: 2 }),
    ]);
    expect(out.reasons).toContain("self_trade");
    expect(out.reasons).toContain("round_trip");
    expect(out.reasons).toContain("provenance_cycle");
    expect(out.score).toBeCloseTo(1 - 0.1 * 0.4 * 0.5);
  });
});
