import { describe, expect, it } from "vitest";

import type { IExplorerRepositories } from "../database/repositories/explorer";
import { makeEnv, RecordingLogger } from "../test/kit";
import type { StoredNftSale, StoredNftTransfer } from "../types";
import {
  detectWash,
  META_NFT_COVERAGE_TS,
  META_NFT_STATS_BLOCK,
  META_NFT_SALES_TOTAL,
  NftStatsJob,
  NFT_STATS_WINDOWS,
} from "./NftStatsJob";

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

const CONFIG = {
  enabled: true,
  tickMs: 60_000,
  catalogRefreshMs: 6 * 3_600_000,
  metaBatch: 5,
  washSaleCap: 1_000,
  coldBatch: 0, // off unless a test is about the rotation
  holderRefreshMs: 15 * 60_000,
  tickBudgetMs: 40_000,
};

function makeJob(
  env: ReturnType<typeof makeEnv>,
  over: Partial<typeof CONFIG> = {},
  options: ConstructorParameters<typeof NftStatsJob>[5] = {},
) {
  return new NftStatsJob(
    env.explorer,
    env.repos.tokens,
    undefined, // no chain client — meta resolution stays fail-soft
    { ...CONFIG, ...over },
    env.logger,
    options,
  );
}

/** The 1h window row for NFT, or undefined before the first recompute. */
async function hourWindow(env: ReturnType<typeof makeEnv>, contract = NFT) {
  return (await env.explorer.nftMarket.statsForContract(contract)).find(
    (w) => w.windowSec === 3_600,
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

describe("NftStatsJob scheduling (event-driven, 2026-10-02)", () => {
  const OTHER = "0x5555555555555555555555555555555555555555";
  const THIRD = "0x6666666666666666666666666666666666666666";

  async function window(env: ReturnType<typeof makeEnv>, windowSec: number, contract = NFT) {
    return (await env.explorer.nftMarket.statsForContract(contract)).find(
      (w) => w.windowSec === windowSec,
    );
  }

  it("recomputes a trade that lands late (old ts, but above the block watermark)", async () => {
    const env = makeEnv();
    await env.explorer.nftMarket.insertSales([sale({ blockNumber: 10, ts: NOW - 100 })]);
    const job = makeJob(env);
    await job.tick(NOW);
    expect((await hourWindow(env))!.saleCount).toBe(1);

    // A lagging normalizer lands block 20 after the tick: its ts is older
    // than the tick's `now`, but block order and ts order still agree.
    await env.explorer.nftMarket.insertSales([sale({ blockNumber: 20, ts: NOW - 90 })]);
    await job.tick(NOW + 60);
    const hour = (await hourWindow(env))!;
    expect(hour.saleCount).toBe(2);
    expect(hour.computedTs).toBe(NOW + 60);
  });

  it("recomputes ONLY the crossed window when a trade leaves it, with no new rows", async () => {
    const env = makeEnv();
    await env.explorer.nftMarket.insertSales([sale({ blockNumber: 10, ts: NOW - 3_500 })]);
    const job = makeJob(env);
    await job.tick(NOW);
    expect((await hourWindow(env))!.saleCount).toBe(1);

    // Still inside the hour at NOW+60 (since = NOW-3540): nothing to do.
    await job.tick(NOW + 60);
    expect((await hourWindow(env))!.computedTs).toBe(NOW);

    // By NOW+200 (since = NOW-3400) the sale has left the hour.
    await job.tick(NOW + 200);
    const hour = (await hourWindow(env))!;
    expect(hour.saleCount).toBe(0);
    expect(hour.computedTs).toBe(NOW + 200);
    const day = (await window(env, 86_400))!;
    expect(day.saleCount).toBe(1); // still inside the day...
    expect(day.computedTs).toBe(NOW); // ...and not recomputed at all
  });

  it("finds a window edge crossed while the process was down (persisted watermarks)", async () => {
    const env = makeEnv();
    await env.explorer.nftMarket.insertSales([sale({ blockNumber: 10, ts: NOW - 3_500 })]);
    await makeJob(env).tick(NOW); // seeds, drains, persists the watermarks

    // "Restart" past the hour edge: a fresh job resumes from meta.
    const restarted = makeJob(env);
    await restarted.tick(NOW + 200);
    expect((await hourWindow(env))!.saleCount).toBe(0);
    // Resumed, not re-seeded: the day window was never touched.
    expect((await window(env, 86_400))!.computedTs).toBe(NOW);
  });

  it("leaves collections whose figures did not move untouched", async () => {
    const env = makeEnv();
    await env.explorer.nftMarket.insertSales([
      sale({ blockNumber: 10, ts: NOW - 100 }),
      sale({ blockNumber: 11, ts: NOW - 100, contract: OTHER }),
    ]);
    const job = makeJob(env);
    await job.tick(NOW);
    await env.explorer.nftMarket.insertSales([sale({ blockNumber: 20, ts: NOW + 30 })]);
    await job.tick(NOW + 60);

    expect((await hourWindow(env, NFT))!.computedTs).toBe(NOW + 60);
    expect((await hourWindow(env, OTHER))!.computedTs).toBe(NOW);
  });

  it("carries holders between throttled refreshes instead of re-scanning tokens", async () => {
    const env = makeEnv();
    let clock = 0;
    const market = env.explorer.nftMarket;
    const holderDistribution = market.holderDistribution.bind(market);
    let holderReads = 0;
    market.holderDistribution = async (c) => {
      holderReads += 1;
      return holderDistribution(c);
    };
    await env.explorer.nft.upsertTransfers([ownership("1", A, 1), ownership("2", B, 2)]);
    await market.insertSales([sale({ blockNumber: 10, ts: NOW - 100 })]);
    const job = makeJob(env, {}, { clock: () => clock });
    await job.tick(NOW);
    expect(holderReads).toBe(1);

    clock = 60_000;
    await market.insertSales([sale({ blockNumber: 20, ts: NOW + 30 })]);
    await job.tick(NOW + 60);
    expect(holderReads).toBe(1); // throttled: carried from the stored rows
    const hour = (await hourWindow(env))!;
    expect(hour.saleCount).toBe(2);
    expect(hour.holders).toBe(2);

    clock = 15 * 60_000;
    await market.insertSales([sale({ blockNumber: 30, ts: NOW + 900 })]);
    await job.tick(NOW + 960);
    expect(holderReads).toBe(2); // due again
  });

  it("stretches the holder throttle for a collection whose holder read is slow", async () => {
    const env = makeEnv();
    let clock = 0;
    const market = env.explorer.nftMarket;
    const holderDistribution = market.holderDistribution.bind(market);
    let holderReads = 0;
    market.holderDistribution = async (c) => {
      holderReads += 1;
      clock += 10_000; // a 10s holder scan → wait ≥ 10,000s (2.8h), not 15 min
      return holderDistribution(c);
    };
    await market.insertSales([sale({ blockNumber: 10, ts: NOW - 100 })]);
    const job = makeJob(env, {}, { clock: () => clock });
    await job.tick(NOW);
    expect(holderReads).toBe(1);

    clock += 20 * 60_000; // past the 15-min floor, well inside the stretch
    await market.insertSales([sale({ blockNumber: 20, ts: NOW + 30 })]);
    await job.tick(NOW + 60);
    expect(holderReads).toBe(1);
    expect((await hourWindow(env))!.saleCount).toBe(2); // the figures still moved

    clock += 3 * 3_600_000;
    await market.insertSales([sale({ blockNumber: 30, ts: NOW + 90 })]);
    await job.tick(NOW + 120);
    expect(holderReads).toBe(2);
  });

  it("throttles mint-only activity to holderRefreshMs, and never drops it", async () => {
    const env = makeEnv();
    let clock = 0;
    const job = makeJob(env, {}, { clock: () => clock });
    await env.explorer.nftMarket.insertSales([sale({ blockNumber: 10, ts: NOW - 100 })]);
    await job.tick(NOW);
    expect((await env.explorer.nftMarket.getCollection(NFT))!.lastActivityTs).toBe(NOW - 100);

    await env.explorer.nftMarket.insertSales([
      sale({ blockNumber: 20, ts: NOW + 30, kind: "mint", seller: ZERO }),
    ]);
    clock = 60_000;
    await job.tick(NOW + 60);
    expect((await env.explorer.nftMarket.getCollection(NFT))!.lastActivityTs).toBe(NOW - 100);
    expect(job.pendingCount()).toBe(1); // deferred, not forgotten

    clock = 15 * 60_000;
    await job.tick(NOW + 900); // no new rows — the throttle alone releases it
    expect((await env.explorer.nftMarket.getCollection(NFT))!.lastActivityTs).toBe(NOW + 30);
    expect(job.pendingCount()).toBe(0);
  });

  it("carries work past the tick budget to the next tick instead of dropping it", async () => {
    const env = makeEnv();
    let clock = 0;
    const market = env.explorer.nftMarket;
    const upsert = market.upsertCollection.bind(market);
    market.upsertCollection = async (row) => {
      clock += 25_000; // each recompute "costs" 25s against a 40s budget
      await upsert(row);
    };
    await market.insertSales([
      sale({ blockNumber: 10, ts: NOW - 100 }),
      sale({ blockNumber: 11, ts: NOW - 100, contract: OTHER }),
      sale({ blockNumber: 12, ts: NOW - 100, contract: THIRD }),
    ]);
    const job = makeJob(env, {}, { clock: () => clock });

    await job.tick(NOW);
    expect(job.pendingCount()).toBe(1); // two fit, one carried
    await job.tick(NOW + 60);
    expect(job.pendingCount()).toBe(0);
    for (const c of [NFT, OTHER, THIRD]) expect(await hourWindow(env, c)).toBeDefined();
  });

  it("retries a failed recompute without failing the tick", async () => {
    const env = makeEnv();
    const market = env.explorer.nftMarket;
    const holders = market.holderDistribution.bind(market);
    let failOnce = true;
    market.holderDistribution = async (c) => {
      if (c === OTHER && failOnce) {
        failOnce = false;
        throw new Error("store blip");
      }
      return holders(c);
    };
    await market.insertSales([
      sale({ blockNumber: 10, ts: NOW - 100 }),
      sale({ blockNumber: 11, ts: NOW - 100, contract: OTHER }),
    ]);
    const job = makeJob(env);

    await job.tick(NOW); // resolves: the failure is logged and requeued
    expect(await hourWindow(env, NFT)).toBeDefined();
    expect(await hourWindow(env, OTHER)).toBeUndefined();
    expect(job.pendingCount()).toBe(1);
    await job.tick(NOW + 60);
    expect(job.pendingCount()).toBe(0);
    expect(await hourWindow(env, OTHER)).toBeDefined();
  });

  it("parks a collection that keeps failing: others keep flowing, its owed work and the marks are held", async () => {
    const env = makeEnv();
    let clock = 0;
    const market = env.explorer.nftMarket;
    const holders = market.holderDistribution.bind(market);
    let poisoned = true;
    market.holderDistribution = async (c) => {
      if (c === OTHER && poisoned) throw new Error("acquire timeout");
      return holders(c);
    };
    await market.insertSales([sale({ blockNumber: 10, ts: NOW - 100, contract: OTHER })]);
    // No rotation: only the park path may reach OTHER here.
    const job = makeJob(env, {}, { clock: () => clock });

    await job.tick(NOW); // attempt 1
    // A fresh trade elsewhere is served in the same tick the poison fails in.
    await market.insertSales([sale({ blockNumber: 20, ts: NOW + 30 })]);
    await job.tick(NOW + 60); // attempt 2
    expect((await hourWindow(env, NFT))!.computedTs).toBe(NOW + 60);
    await job.tick(NOW + 120); // attempt 3: parked, not dropped
    expect(job.pendingCount()).toBe(1);
    // Name resolution kept running throughout ("" = checked, nothing found).
    expect((await market.getCollection(NFT))!.name).toBe("");
    // The watermarks never moved past the owed work.
    expect(await env.explorer.meta.getNumber(META_NFT_STATS_BLOCK)).toBeUndefined();

    poisoned = false;
    clock = 29 * 60_000;
    await job.tick(NOW + 180); // still inside the back-off
    expect(await hourWindow(env, OTHER)).toBeUndefined();
    clock = 31 * 60_000;
    await job.tick(NOW + 240); // released, retried, settled
    expect(await hourWindow(env, OTHER)).toBeDefined();
    expect(job.pendingCount()).toBe(0);
    expect(await env.explorer.meta.getNumber(META_NFT_STATS_BLOCK)).toBe(20);
  });

  it("serves a slow claim inside a hot recompute only while deferrable work is allowed", async () => {
    const env = makeEnv();
    // Distress from the very first tick: the first-run seed (NFT) waits in slow.
    let lag: number | null = 5_000;
    const job = makeJob(
      env,
      {},
      { lagGate: { probe: async () => lag, yieldAboveBlocks: 2_000, resumeAtBlocks: 500 } },
    );
    await env.explorer.nftMarket.insertSales([sale({ blockNumber: 10, ts: NOW - 100 })]);
    await job.tick(NOW);
    expect(await hourWindow(env)).toBeUndefined();

    // A live trade on the same collection: exact work runs, but the slow
    // claim (the full seed recompute) stays behind the gate.
    await env.explorer.nftMarket.insertSales([sale({ blockNumber: 20, ts: NOW + 30 })]);
    await job.tick(NOW + 60);
    expect((await hourWindow(env))!.saleCount).toBe(2);
    expect(job.pendingCount()).toBe(1);

    lag = 100;
    await env.explorer.nftMarket.insertSales([sale({ blockNumber: 30, ts: NOW + 90 })]);
    await job.tick(NOW + 120); // healthy: the hot recompute absorbs the slow claim
    expect(job.pendingCount()).toBe(0);
    expect((await hourWindow(env))!.saleCount).toBe(3);
  });

  it("rotates collections stalest first and writes the coverage counters", async () => {
    const env = makeEnv();
    const old = NOW - 40 * 86_400; // outside every window: only the rotation reaches these
    await env.explorer.nftMarket.insertSales([
      sale({ blockNumber: 10, ts: old, contract: OTHER }),
      sale({ blockNumber: 11, ts: old }),
    ]);
    const job = makeJob(env, { coldBatch: 1 });

    await job.tick(NOW);
    // No registry rows yet, so the contract tiebreak decides: NFT (0x44..) first.
    expect(await env.explorer.nftMarket.getCollection(NFT)).toBeDefined();
    expect(await env.explorer.nftMarket.getCollection(OTHER)).toBeUndefined();
    expect(await env.explorer.meta.getNumber(META_NFT_SALES_TOTAL)).toBe(2);

    await job.tick(NOW + 60);
    expect(await env.explorer.nftMarket.getCollection(OTHER)).toBeDefined();
  });

  it("orders the boot rotation by registry updated_ts, oldest first", async () => {
    const env = makeEnv();
    const market = env.explorer.nftMarket;
    const old = NOW - 40 * 86_400;
    await market.insertSales([
      sale({ blockNumber: 10, ts: old }),
      sale({ blockNumber: 11, ts: old, contract: OTHER }),
    ]);
    const registry = (contract: string, updatedTs: number) => ({
      contract, name: null, symbol: null, standard: null, holderCount: 0, lifetimeSales: 0,
      firstSaleTs: null, lastActivityTs: null, updatedTs, coverImage: null,
    });
    await market.upsertCollection(registry(NFT, 500));
    await market.upsertCollection(registry(OTHER, 100)); // staler
    // A fresh coverage stamp: the full catalog is not due, so the boot list rules.
    await env.explorer.meta.setNumber(META_NFT_COVERAGE_TS, NOW);
    const job = makeJob(env, { coldBatch: 1 });

    await job.tick(NOW);
    expect((await market.getCollection(OTHER))!.updatedTs).toBe(NOW);
    expect((await market.getCollection(NFT))!.updatedTs).toBe(500);
  });

  it("keeps exact work running in explorer distress and pauses the rest (sticky)", async () => {
    const env = makeEnv();
    let lag: number | null = 5_000;
    const job = makeJob(
      env,
      { coldBatch: 5 },
      { lagGate: { probe: async () => lag, yieldAboveBlocks: 2_000, resumeAtBlocks: 500 } },
    );
    await env.explorer.nftMarket.insertSales([
      sale({ blockNumber: 10, ts: NOW - 40 * 86_400, contract: OTHER }), // cold
      sale({ blockNumber: 11, ts: NOW - 100 }), // first-run seed (slow queue)
    ]);

    await job.tick(NOW);
    expect(await hourWindow(env, NFT)).toBeUndefined(); // the seed is deferrable
    expect(await env.explorer.meta.getNumber(META_NFT_SALES_TOTAL)).toBeUndefined();

    await env.explorer.nftMarket.insertSales([
      sale({ blockNumber: 20, ts: NOW + 30, contract: THIRD }),
    ]);
    lag = 1_000; // below the yield line but above resume: still paused
    await job.tick(NOW + 60);
    expect(await hourWindow(env, THIRD)).toBeDefined(); // a live trade is exact work
    expect(await hourWindow(env, NFT)).toBeUndefined();
    expect(await env.explorer.nftMarket.getCollection(OTHER)).toBeUndefined();

    lag = 400;
    await job.tick(NOW + 120);
    expect(await hourWindow(env, NFT)).toBeDefined();
    expect(await env.explorer.nftMarket.getCollection(OTHER)).toBeDefined();
  });

  it("pages the tape newest first across the cursor without skips or repeats", async () => {
    const env = makeEnv();
    // Same-second ties across blocks and fills: the ts-led order must still
    // equal (block, log, fill) DESC exactly.
    await env.explorer.nftMarket.insertSales([
      sale({ blockNumber: 1, ts: NOW - 10, txHash: "0xa" }),
      sale({ blockNumber: 2, ts: NOW - 10, txHash: "0xb" }),
      sale({ blockNumber: 2, ts: NOW - 10, txHash: "0xc", logIndex: 1 }),
      sale({ blockNumber: 2, ts: NOW - 10, txHash: "0xc", logIndex: 1, fillIndex: 1 }),
      sale({ blockNumber: 3, ts: NOW - 5, txHash: "0xd" }),
      sale({ blockNumber: 4, ts: NOW - 5, txHash: "0xe", contract: OTHER }),
    ]);
    const seen: string[] = [];
    let cursor: { block: number; logIndex: number; fillIndex: number } | undefined;
    for (let page = 0; page < 5; page++) {
      const rows = await env.explorer.nftMarket.salesByContract(NFT, 2, cursor);
      if (rows.length === 0) break;
      for (const r of rows) seen.push(`${r.blockNumber}:${r.logIndex}:${r.fillIndex}`);
      const last = rows[rows.length - 1];
      cursor = { block: last.blockNumber, logIndex: last.logIndex, fillIndex: last.fillIndex };
    }
    expect(seen).toEqual(["3:0:0", "2:1:1", "2:1:0", "2:0:0", "1:0:0"]);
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

describe("NftStatsJob shutdown", () => {
  /**
   * 2026-10-07 22:30Z: the box explorer logged "Cannot use a pool after
   * calling end on the pool" from [nft-stats] on every restart: stop() only
   * cleared the interval, and the tick it had started kept recomputing into
   * the closed pool. stop() now waits for that tick, which ends after the
   * collection in flight; the rest stays owed.
   */
  const POOL_CLOSED = "Cannot use a pool after calling end on the pool";
  const NFT2 = "0x5555555555555555555555555555555555555555";

  function gate(): { promise: Promise<void>; open: () => void } {
    let open!: () => void;
    const promise = new Promise<void>((resolve) => (open = resolve));
    return { promise, open };
  }

  /**
   * The explorer store as the job sees it, failing like a closed pg pool once
   * `store.closed` is set, and holding the first per-collection read until
   * `hold` opens (the tick is then mid-recompute).
   */
  function closableExplorer(env: ReturnType<typeof makeEnv>) {
    const store = { closed: false, afterClose: [] as string[], entered: gate(), hold: gate(), held: false };
    const guard = <T extends object>(repo: T): T =>
      new Proxy(repo, {
        get(target, prop, receiver) {
          const value: unknown = Reflect.get(target, prop, receiver);
          if (typeof value !== "function") return value;
          return async (...args: unknown[]) => {
            if (prop === "statsForContract" && !store.held) {
              store.held = true;
              store.entered.open();
              await store.hold.promise;
            }
            if (store.closed) {
              store.afterClose.push(String(prop));
              throw new Error(POOL_CLOSED);
            }
            return (value as (...a: unknown[]) => unknown).apply(target, args);
          };
        },
      });
    const explorer: IExplorerRepositories = {
      ...env.explorer,
      nftMarket: guard(env.explorer.nftMarket),
      meta: guard(env.explorer.meta),
    };
    return { explorer, store };
  }

  async function seedTwoCollections(env: ReturnType<typeof makeEnv>): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    await env.explorer.nftMarket.insertSales([
      sale({ contract: NFT, ts: now - 100 }),
      sale({ contract: NFT2, ts: now - 100 }),
    ]);
  }

  it("stop() waits for the collection in flight, recomputes no other, and nothing reads the store after", async () => {
    const env = makeEnv();
    await seedTwoCollections(env);
    const { explorer, store } = closableExplorer(env);
    const logger = new RecordingLogger();
    const job = new NftStatsJob(explorer, env.repos.tokens, undefined, { ...CONFIG, tickMs: 5 }, logger);

    await job.start();
    await store.entered.promise; // first collection mid-recompute
    let stopped = false;
    const stopping = job.stop().then(() => (stopped = true));
    for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r));
    expect(stopped).toBe(false);

    store.hold.open();
    await stopping;
    store.closed = true; // what Application does once every stop() has resolved

    const withStats = [];
    for (const c of [NFT, NFT2]) {
      if ((await env.explorer.nftMarket.statsForContract(c)).length > 0) withStats.push(c);
    }
    expect(withStats).toHaveLength(1); // the one in flight finished; the tick ended there
    expect(job.pendingCount()).toBe(1); // the other stays owed for the next boot
    expect(store.afterClose).toEqual([]);
    expect(logger.at("error")).toEqual([]);
    expect(logger.at("warn")).toEqual([]);
  });

  it("a recompute cut off by the closed pool is a quiet stop, not an error", async () => {
    const env = makeEnv();
    await seedTwoCollections(env);
    const { explorer, store } = closableExplorer(env);
    const logger = new RecordingLogger();
    const job = new NftStatsJob(explorer, env.repos.tokens, undefined, { ...CONFIG, tickMs: 5 }, logger);

    await job.start();
    await store.entered.promise;
    const stopping = job.stop();
    store.closed = true; // the drain budget ran out with the tick still running
    store.hold.open();
    await stopping;

    expect(store.afterClose.length).toBeGreaterThan(0);
    expect(logger.at("error")).toEqual([]);
    expect(logger.at("warn")).toEqual([]);
    expect(logger.at("info").filter((l) => l.meta?.stopping === true).map((l) => l.message)).toEqual([
      "NFT stats recompute failed",
    ]);
  });
});
