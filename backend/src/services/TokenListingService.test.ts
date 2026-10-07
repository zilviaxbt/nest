import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  lengthPrefilterDigits,
  LISTINGS_ETH_USD_KEY,
  sanitizeWethDecimals,
} from "../database/repositories/listingRebuildSql";
import type { IMetaRepository, IRepositories } from "../interfaces";
import { BackfillTracker } from "../monitoring/BackfillTracker";
import {
  LISTINGS_LAST_REFRESH_KEY,
  META_RECORD_MIN_INTERVAL_MS,
  parseListingsRefreshRecord,
} from "../monitoring/metaRecords";
import type { PriceService } from "../pricing";
import type { DexConfig, Pair, Token } from "../types";
import { makeEnv, NoopLogger } from "../test/kit";
import { rawToNumber } from "../utils";
import {
  nextRefreshDelayMs,
  TokenListingRefresher,
  TokenListingService,
  type ListingRefreshResult,
} from "./TokenListingService";

/**
 * The degraded-pricing wipe guards (2026-09-20): with the node frozen five
 * days, every ETH/USD reference pool read as stale, getNativeUsd() went null,
 * every pair's WETH liquidity computed as 0, the floor filtered ALL of them,
 * and refresh() wrote an EMPTY set — replaceAll([])'s empty-input path
 * deleted the entire screener, every 30 seconds, for days. A rebuild that
 * cannot price the market must keep the last-good listing, never wipe it.
 *
 * Since 2026-09-30 the fold runs in SQL by default with the JS loop kept as
 * the rollback path; every guard must hold on BOTH (describe.each below).
 */

const WETH = "0x000000000000000000000000000000000000beef";
const TKA = "0x00000000000000000000000000000000000000aa";
const POOL = "0x0000000000000000000000000000000000000a0a";

function token(address: string, symbol: string): Token {
  return { address, symbol, name: symbol, decimals: 18, totalSupply: "0", firstSeenBlock: 1, logoUrl: null };
}

function pair(): Pair {
  return {
    address: POOL,
    token0: TKA,
    token1: WETH,
    factory: "0xfac",
    createdBlock: 1,
    // 1 WETH each side — real liquidity once a rate exists.
    reserve0: "1000000000000000000",
    reserve1: "1000000000000000000",
    version: "v2",
    sqrtPriceX96: null,
    feeTier: 3000,
    lastBlock: 1,
    lastTs: 1_700_000_000,
  };
}

function dex(): DexConfig {
  return {
    factories: [], v3Factories: [], trustedFactories: [], poolProvenance: "observe",
    v3RefreshIntervalMs: 0, v3RefreshMaxPools: 0,
    v4PoolManagers: [], v4Disabled: false, v4InitPrepassEnabled: false, wrappedNative: WETH, stablecoins: [],
    minLiquidityNative: 0, minMarketCapLiquidityUsd: 0, maxMarketCapUsd: 1e15,
    listedQuotes: [], excludeStableBases: false, minListingLiquidityUsd: 100,
  };
}

async function seed(repos: IRepositories): Promise<void> {
  await repos.tokens.upsert(token(WETH, "WETH"));
  await repos.tokens.upsert(token(TKA, "TKA"));
  await repos.pairs.upsert(pair());
  // A last-good listing that MUST survive a degraded refresh.
  await repos.tokenListings.replaceAll([{
    address: TKA, primaryPool: POOL, volume24hUsd: 5, volume24hNative: 1, txns24h: 2,
    priceChange24h: null, liquidityUsd: 4_000, liquidityNative: null, pairCount: 1, lastTs: 10, updatedAt: 10,
  }]);
}

describe("refresh cadence invariant", () => {
  it("never schedules the next refresh sooner than the last one took", () => {
    // 2026-09-23: against ~1M pairs a refresh runs minutes; a 30s interval
    // meant back-to-back grinds that starved the live poller and kept the
    // gap-replay gate shut. The interval is a floor, not a metronome.
    expect(nextRefreshDelayMs(30_000, 240_000)).toBe(240_000);
    expect(nextRefreshDelayMs(300_000, 240_000)).toBe(300_000);
    expect(nextRefreshDelayMs(30_000, 500)).toBe(30_000);
  });
});

describe.each(["sql", "in-process"] as const)("TokenListingService degraded-pricing guards [%s]", (mode) => {
  it("keeps the last-good listing when the ETH/USD reference is unavailable", async () => {
    const { repos } = makeEnv();
    await seed(repos);
    const price = {
      getNativeUsd: async () => null, // every reference pool stale
      primeTokens: () => {},
      isStablecoin: async () => false,
    } as unknown as PriceService;

    const svc = new TokenListingService(repos, price, dex(), mode);
    expect(await svc.refresh()).toBe(-1); // skipped, not an empty rebuild
    expect(await svc.refreshOutcome()).toEqual({ outcome: "skipped-no-rate", rows: null });

    const kept = await repos.tokenListings.getMany([TKA]);
    expect(kept.get(TKA)?.liquidityUsd).toBe(4_000); // untouched
    // No rate, no rebuild — and no rate recorded for readers to convert at.
    expect(await repos.meta.get(LISTINGS_ETH_USD_KEY)).toBeUndefined();
  });

  it("refuses to write zero rows out of a nonempty market", async () => {
    const { repos } = makeEnv();
    await seed(repos);
    const price = {
      // A rate exists, but the floor filters every pair (reserves too thin
      // for the $100 minimum at this rate) — same wipe shape, different path.
      // On the SQL path the 19-digit reserve never even converts: the length
      // pre-filter sits at 24 digits for floor 100 / rate 1e-6, so liquidity
      // reads 0, while the candidates probe says the market is nonempty.
      getNativeUsd: async () => 0.000001,
      primeTokens: () => {},
      isStablecoin: async () => false,
    } as unknown as PriceService;

    const svc = new TokenListingService(repos, price, dex(), mode);
    expect(await svc.refresh()).toBe(-1);
    expect(await svc.refreshOutcome()).toEqual({ outcome: "refused-empty", rows: null });
    const kept = await repos.tokenListings.getMany([TKA]);
    expect(kept.size).toBe(1);
    expect(kept.get(TKA)?.liquidityUsd).toBe(4_000);
    // A refused rebuild keeps the last-good rows AND the rate they were valued at.
    expect(await repos.meta.get(LISTINGS_ETH_USD_KEY)).toBeUndefined();
  });

  it("still rebuilds normally when pricing works", async () => {
    const { repos } = makeEnv();
    await seed(repos);
    const price = {
      getNativeUsd: async () => 2_000, // 2 WETH ≈ $4k liquidity — over the floor
      primeTokens: () => {},
      isStablecoin: async () => false,
    } as unknown as PriceService;

    const svc = new TokenListingService(repos, price, dex(), mode);
    expect(await svc.refresh()).toBe(1);
    const row = (await repos.tokenListings.getMany([TKA])).get(TKA);
    expect(row?.primaryPool).toBe(POOL);
    expect(row?.liquidityUsd).toBeCloseTo(4_000, 5);
    // Both modes store native liquidity and record the rate they valued it at;
    // the read is native × that rate.
    expect(await repos.meta.get(LISTINGS_ETH_USD_KEY)).toMatch(/^2000@\d+$/);
    expect(row?.liquidityNative).toBeCloseTo(2, 12);
    expect(row?.liquidityUsd).toBe((row?.liquidityNative ?? NaN) * 2_000);
    // No pair_hourly rows ⇒ no window stats: volumes 0, txns 0, change NULL.
    expect(row?.volume24hUsd).toBe(0);
    expect(row?.volume24hNative).toBe(0);
    expect(row?.txns24h).toBe(0);
    expect(row?.priceChange24h).toBeNull();
    expect(row?.pairCount).toBe(1);
    expect(row?.lastTs).toBe(1_700_000_000);
  });
});

/*
 * The refresher's dex_meta record (`listings:last_refresh`) and its task line.
 * A guard-held rebuild returns -1, which once reached the ops dashboard as
 * "-1 listings"; the record is what lets the dashboard say for how long the
 * screener has been frozen, across restarts.
 */
describe("TokenListingRefresher — listings record and task line", () => {
  const T = 1_790_809_917_000;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function scripted(results: Array<ListingRefreshResult | Error>) {
    const queue = [...results];
    return {
      attachLogger: () => {},
      refreshOutcome: vi.fn(async () => {
        const next = queue.shift();
        if (next === undefined) throw new Error("script exhausted");
        if (next instanceof Error) throw next;
        return next;
      }),
    } as unknown as TokenListingService;
  }
  function meta(seed?: string) {
    const m = new Map<string, string>(seed ? [[LISTINGS_LAST_REFRESH_KEY, seed]] : []);
    const set = vi.fn(async (k: string, v: string) => void m.set(k, v));
    const store = {
      get: async (k: string) => m.get(k),
      set,
      getNumber: async () => undefined,
      setNumber: async () => {},
    } as unknown as IMetaRepository;
    return { m, set, store, record: () => parseListingsRefreshRecord(m.get(LISTINGS_LAST_REFRESH_KEY)) };
  }
  const task = (tracker: BackfillTracker) => tracker.snapshot().find((t) => t.id === "token-listings")!;

  it("a guard-held first run says so instead of rendering -1 as a count", async () => {
    const tracker = new BackfillTracker();
    const db = meta();
    const r = new TokenListingRefresher(
      scripted([{ outcome: "skipped-no-rate", rows: null }]),
      30_000,
      new NoopLogger(),
      tracker,
      db.store,
    );
    await r.runOnce();
    const t = task(tracker);
    expect(t.detail).toContain("guard held (no ETH/USD reference)");
    expect(t.detail).not.toMatch(/-1/);
    expect(t.status).toBe("pending");
    expect(db.record()).toEqual({
      lastRunAt: T,
      lastOutcome: "skipped-no-rate",
      lastOkAt: null,
      rows: null,
      consecutiveSkips: 1,
    });
  });

  it("updates the task every run: a skip after a good rebuild keeps it complete and names the kept rows", async () => {
    const tracker = new BackfillTracker();
    const db = meta();
    const r = new TokenListingRefresher(
      scripted([
        { outcome: "ok", rows: 129_393 },
        { outcome: "skipped-no-rate", rows: null },
        { outcome: "skipped-no-rate", rows: null },
        new Error("relation pair_stats_24h does not exist"),
      ]),
      30_000,
      new NoopLogger(),
      tracker,
      db.store,
    );
    await r.runOnce();
    expect(task(tracker)).toMatchObject({ status: "complete", detail: "129,393 listings" });
    vi.setSystemTime(T + 30_000);
    await r.runOnce();
    vi.setSystemTime(T + 60_000);
    await r.runOnce();
    expect(task(tracker)).toMatchObject({ status: "complete" });
    expect(task(tracker).detail).toBe(
      "Rebuild guard held (no ETH/USD reference) · 2× in a row — screener keeps 129,393 rows from 23:11Z",
    );
    vi.setSystemTime(T + 90_000);
    await r.runOnce();
    expect(task(tracker).detail).toContain("Rebuild failed: relation pair_stats_24h does not exist · 3× in a row");
    expect(db.record()).toEqual({
      lastRunAt: T + 90_000,
      lastOutcome: "error",
      lastOkAt: T,
      rows: 129_393,
      consecutiveSkips: 3,
    });
  });

  it("writes the record at most once per 30 s", async () => {
    const db = meta();
    const r = new TokenListingRefresher(
      scripted([
        { outcome: "ok", rows: 10 },
        { outcome: "ok", rows: 11 },
        { outcome: "ok", rows: 12 },
      ]),
      5_000,
      new NoopLogger(),
      undefined,
      db.store,
    );
    await r.runOnce();
    vi.setSystemTime(T + 5_000);
    await r.runOnce(); // held back by the floor
    expect(db.set).toHaveBeenCalledTimes(1);
    expect(r.lastRecord()?.rows).toBe(11);
    vi.setSystemTime(T + META_RECORD_MIN_INTERVAL_MS);
    await r.runOnce();
    expect(db.set).toHaveBeenCalledTimes(2);
    expect(db.record()).toMatchObject({ rows: 12, lastOkAt: T + META_RECORD_MIN_INTERVAL_MS });
  });

  it("a restart mid-streak keeps the streak and the last good rebuild time (one read at the first run)", async () => {
    const db = meta(
      JSON.stringify({ lastRunAt: T - 60_000, lastOutcome: "skipped-no-rate", lastOkAt: T - 3_600_000, rows: 129_393, consecutiveSkips: 9 }),
    );
    const r = new TokenListingRefresher(
      scripted([{ outcome: "skipped-no-rate", rows: null }]),
      30_000,
      new NoopLogger(),
      undefined,
      db.store,
    );
    await r.runOnce();
    expect(db.record()).toEqual({
      lastRunAt: T,
      lastOutcome: "skipped-no-rate",
      lastOkAt: T - 3_600_000,
      rows: 129_393,
      consecutiveSkips: 10,
    });
  });

  it("runs without a store (tests, scripts): no record, the task line still updates", async () => {
    const tracker = new BackfillTracker();
    const r = new TokenListingRefresher(scripted([{ outcome: "refused-empty", rows: null }]), 30_000, new NoopLogger(), tracker);
    await r.runOnce();
    expect(task(tracker).detail).toBe(
      "Rebuild refused (zero rows from a nonempty market) — screener keeps its last-good rows",
    );
  });
});

describe("listing rebuild parameter helpers", () => {
  it("lengthPrefilterDigits stays strictly conservative and disables itself when it cannot help", () => {
    expect(lengthPrefilterDigits(50, 2695.4579585963747, 18)).toBe(14);
    expect(lengthPrefilterDigits(50, 3000, 18)).toBe(14);
    expect(lengthPrefilterDigits(0, 3000, 18)).toBe(0); // floor 0 keeps zero-liquidity pairs
    expect(lengthPrefilterDigits(50, null, 18)).toBe(0); // no rate → every liquidity is 0 anyway
    expect(lengthPrefilterDigits(50, 1e-6, 18)).toBe(24);
    expect(lengthPrefilterDigits(50, 3000, null)).toBe(0); // unusable decimals → liquidity 0
  });

  it("never skips a reserve that could have cleared the floor (seeded property)", () => {
    // mulberry32 — fixed seed, no Date.now.
    let s = 0x9e3779b9;
    const rand = () => {
      s = (s + 0x6d2b79f5) | 0;
      let t = Math.imul(s ^ (s >>> 15), 1 | s);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const cases: Array<[number, number]> = [
      [50, 2695.4579585963747],
      [100, 1e-6],
      [64, 2048],
      [1, 50_000],
    ];
    for (const [minLiq, ethUsd] of cases) {
      const digits = lengthPrefilterDigits(minLiq, ethUsd, 18);
      for (let i = 0; i < 2_000; i++) {
        const len = 1 + Math.floor(rand() * 40);
        let raw = String(1 + Math.floor(rand() * 9));
        while (raw.length < len) raw += String(Math.floor(rand() * 10));
        if (raw.length < digits) {
          expect(rawToNumber(raw, 18) * 2 * ethUsd).toBeLessThan(minLiq);
        }
      }
    }
  });

  it("sanitizeWethDecimals mirrors rawToNumber's throw→0 domain", () => {
    expect(sanitizeWethDecimals(18)).toBe(18);
    expect(sanitizeWethDecimals(0)).toBe(0);
    expect(sanitizeWethDecimals(18.5)).toBeNull();
    expect(sanitizeWethDecimals(81)).toBeNull();
    expect(sanitizeWethDecimals(-1)).toBeNull();
  });
});
