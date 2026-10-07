import { describe, expect, it } from "vitest";

import {
  listingChangeTuple,
  LISTINGS_ETH_USD_KEY,
  LISTINGS_STAMP_MAX_FUTURE_SEC,
} from "../database/repositories/listingRebuildSql";
import type { IRepositories, PairWindowStats, TokenListingRebuildParams, TokenListingRow } from "../interfaces";
import { STABLE_SYMBOLS, type PriceService } from "../pricing";
import type { DexConfig, Pair, Token } from "../types";
import { makeEnv } from "../test/kit";
import { rawToNumber } from "../utils";
import { TokenListingService } from "./TokenListingService";

/**
 * PARITY: the SQL-side listing rebuild against the reference JS fold, both
 * running as the PRODUCTION service ("sql" vs "in-process" mode) on the same
 * seeded SQLite market. Whole rows are compared with toEqual, which is
 * Object.is on numbers — BIT-exact, no tolerance. That holds because the
 * SQLite twin sums with a sequential-+= user aggregate in the JS scan order
 * (last_ts DESC) and converts reserves through rawToNumber itself; the one
 * place bit-exactness is not claimed is spelled out at its config (e).
 *
 * The seeded market deliberately hits every branch the fold has: '0' and dust
 * reserves, 15..40-digit reserves, exact liquidity ties (duplicated reserves),
 * random pair orientation (W as token0 or token1), stablecoin bases by symbol
 * (ASCII, lower-case, exotic Unicode) and by configured address, near-misses
 * that must NOT count as stable (trailing space, >32 chars, empty), bases with
 * no tokens row, a listed non-W quote and a never-listed quote, pair_hourly
 * buckets in and out of the window with every price_open/close shape, and
 * tx_counts over the 1e9 cap.
 */

// ------------------------------- generator ---------------------------------

/** mulberry32: fixed seeds, no Date.now anywhere in the data. */
function mulberry32(seed: number): () => number {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const hex = (prefix: string, i: number): string =>
  "0x" + prefix + i.toString(16).padStart(40 - prefix.length, "0");

const W = hex("ee", 1);
const Q = hex("dd", 1); // a listed non-W quote in some configs
const N = hex("cc", 1); // a quote that is NEVER listed
const LAST_GOOD_ADDR = hex("dead", 1); // never a base
const BOUNDARY_BASE = hex("bb", 9999);

const SYMBOLS = [
  "ABC",
  "MOON",
  "usdc", // stable (JS toUpperCase)
  "USDT", // stable
  "Dai", // stable
  "USDC ", // trailing space → NOT stable
  "USDC" + "x".repeat(36), // >32 chars → NOT stable
  "daı", // dotless ı → "DAI" under JS/PG upper → stable
  "uſdc", // long s → "USDC" → stable
  "PEPE",
  "", // empty → not stable
  "TUSD", // stable
];

function token(address: string, symbol: string, decimals: number): Token {
  return { address, symbol, name: symbol || "anon", decimals, totalSupply: "0", firstSeenBlock: 1, logoUrl: null };
}

function digits(rng: () => number, len: number): string {
  let s = String(1 + Math.floor(rng() * 9));
  while (s.length < len) s += String(Math.floor(rng() * 10));
  return s;
}

interface HourlyRow {
  pair: string;
  hour: number;
  volumeUsd: number;
  volumeNative: number;
  txCount: number;
  priceOpen: number | null;
  priceClose: number | null;
}

interface Market {
  tokens: Token[];
  pairs: Pair[];
  hourly: HourlyRow[];
  stableAddresses: string[];
}

interface GenOptions {
  wethDecimals?: number;
  nBases?: number;
  nPairs?: number;
  /** Put one base into STABLECOIN_ADDRESSES. */
  configuredStableBase?: boolean;
  /** Add the exact-$64 boundary pair (0.015625 WETH at ethUsd 2048). */
  boundaryPair?: boolean;
}

function genMarket(seed: number, opts: GenOptions = {}): Market {
  const rng = mulberry32(seed);
  const wethDecimals = opts.wethDecimals ?? [18, 18, 18, 9, 6][Math.floor(rng() * 5)];
  const nBases = opts.nBases ?? 30 + Math.floor(rng() * 51);
  const nPairs = opts.nPairs ?? 120 + Math.floor(rng() * 281);

  const tokens: Token[] = [token(W, "WETH", wethDecimals), token(Q, rng() < 0.5 ? "USDG" : "QQQ", 6), token(N, "NNN", 18)];
  const bases: string[] = [];
  for (let i = 0; i < nBases; i++) {
    const address = hex("bb", i + 1);
    bases.push(address);
    // 8-10% of bases have NO tokens row — dropped by the token-row requirement.
    if (rng() < 0.09) continue;
    tokens.push(token(address, SYMBOLS[Math.floor(rng() * SYMBOLS.length)], 18));
  }
  const stableAddresses: string[] = [];
  if (opts.configuredStableBase) stableAddresses.push(bases[Math.floor(rng() * bases.length)]);

  // last_ts: a shuffled permutation of DISTINCT values, so the JS scan order
  // (last_ts DESC, ties arbitrary) is a total order and every tie-break is
  // deterministic on both sides. (Ties in last_ts are covered by a targeted
  // fixture below, where the divergence is documented.)
  const tsPool = Array.from({ length: nPairs }, (_, i) => 1_700_000_000 + (i + 1) * 7);
  for (let i = tsPool.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [tsPool[i], tsPool[j]] = [tsPool[j], tsPool[i]];
  }

  const pairs: Pair[] = [];
  const wReserveByBase = new Map<string, string[]>();
  for (let i = 0; i < nPairs; i++) {
    const base = bases[Math.floor(rng() * bases.length)];
    const r = rng();
    const quote = r < 0.8 ? W : r < 0.9 ? Q : N;
    let wRaw: string;
    const shape = rng();
    if (shape < 0.3) wRaw = "0";
    else if (shape < 0.5) wRaw = digits(rng, 1 + Math.floor(rng() * 14));
    else wRaw = digits(rng, 15 + Math.floor(rng() * 26));
    const earlier = wReserveByBase.get(base);
    if (earlier && earlier.length > 0 && rng() < 0.08) wRaw = earlier[Math.floor(rng() * earlier.length)];
    wReserveByBase.set(base, [...(earlier ?? []), wRaw]);
    const other = digits(rng, 1 + Math.floor(rng() * 30));
    const wFirst = rng() < 0.5;
    const version = (["v2", "v3", "v4"] as const)[Math.floor(rng() * 3)];
    pairs.push({
      address: hex("aa", i + 1),
      token0: wFirst ? quote : base,
      token1: wFirst ? base : quote,
      factory: "0xfac",
      createdBlock: i + 1,
      reserve0: wFirst ? wRaw : other,
      reserve1: wFirst ? other : wRaw,
      version,
      sqrtPriceX96: version === "v2" ? null : "1",
      feeTier: 3000,
      lastBlock: i + 1,
      lastTs: tsPool[i],
    });
  }
  if (opts.boundaryPair) {
    // 0.015625 WETH is an exact double; × 2 × 2048 = exactly $64. Its own
    // base with a non-stable symbol, so nothing else can hide the boundary.
    tokens.push(token(BOUNDARY_BASE, "BOUND", 18));
    pairs.push({
      address: hex("aa", 9999),
      token0: BOUNDARY_BASE,
      token1: W,
      factory: "0xfac",
      createdBlock: 9999,
      reserve0: "1",
      reserve1: "15625000000000000",
      version: "v2",
      sqrtPriceX96: null,
      feeTier: 3000,
      lastBlock: 9999,
      lastTs: 1_800_000_000,
    });
  }

  // pair_hourly buckets relative to the real clock (the service's window is
  // Date.now()-based); k ∈ 0..26 puts some buckets outside the 24h window.
  const nowHour = Math.floor(Date.now() / 1000 / 3600) * 3600;
  const hourly: HourlyRow[] = [];
  for (const p of pairs) {
    if (rng() >= 0.6) continue;
    const buckets = 1 + Math.floor(rng() * 4);
    const used = new Set<number>();
    for (let b = 0; b < buckets; b++) {
      const k = Math.floor(rng() * 27);
      if (used.has(k)) continue;
      used.add(k);
      const po = rng();
      const pc = rng();
      const txr = rng();
      hourly.push({
        pair: p.address,
        hour: nowHour - k * 3600,
        volumeUsd: rng() < 0.15 ? 0 : rng() * 1e5,
        volumeNative: rng() < 0.15 ? 0 : rng() * 40,
        txCount: txr < 0.02 ? 1.5e9 : Math.floor(rng() * 61),
        priceOpen: po < 0.2 ? 0 : po < 0.4 ? null : rng() * 1e-3,
        priceClose: pc < 0.15 ? null : pc < 0.3 ? 0 : pc < 0.45 ? -rng() * 1e-3 : rng() * 1e-3,
      });
    }
  }
  return { tokens, pairs, hourly, stableAddresses };
}

async function seedMarket(repos: IRepositories, m: Market): Promise<void> {
  for (const t of m.tokens) await repos.tokens.upsert(t);
  for (const p of m.pairs) await repos.pairs.upsert(p);
  if (m.hourly.length > 0) await repos.pairHourly.upsertMany(m.hourly);
}

// ------------------------------- harness -----------------------------------

const LAST_GOOD: TokenListingRow = {
  address: LAST_GOOD_ADDR,
  primaryPool: hex("aa", 7777),
  volume24hUsd: 5,
  volume24hNative: 1,
  txns24h: 2,
  priceChange24h: null,
  liquidityUsd: 4_000,
  liquidityNative: null, // a row written before the native column: reads back its stored USD
  pairCount: 1,
  lastTs: 10,
  updatedAt: 10,
};

interface Cfg {
  listedQuotes: string[];
  excludeStableBases: boolean;
  minListingLiquidityUsd: number;
  ethUsd: number | null;
  stablecoins?: string[];
}

function dexConfig(c: Cfg, stablecoins: string[]): DexConfig {
  return {
    factories: [], v3Factories: [], trustedFactories: [], poolProvenance: "observe",
    v3RefreshIntervalMs: 0, v3RefreshMaxPools: 0,
    v4PoolManagers: [], v4Disabled: false, v4InitPrepassEnabled: false, wrappedNative: W, stablecoins,
    minLiquidityNative: 0, minMarketCapLiquidityUsd: 0, maxMarketCapUsd: 1e15,
    listedQuotes: c.listedQuotes, excludeStableBases: c.excludeStableBases,
    minListingLiquidityUsd: c.minListingLiquidityUsd,
  };
}

/**
 * The REAL isStablecoin decision (PriceService.isStable): configured address
 * OR (a tokens row exists AND its symbol upper-cases into STABLE_SYMBOLS).
 */
function priceStub(repos: IRepositories, ethUsd: number | null, stableAddresses: string[]): PriceService {
  const configured = new Set(stableAddresses.map((a) => a.toLowerCase()));
  return {
    getNativeUsd: async () => ethUsd,
    primeTokens: () => {},
    isStablecoin: async (address: string) => {
      const a = address.toLowerCase();
      if (configured.has(a)) return true;
      const row = await repos.tokens.get(a);
      if (!row) return false;
      const sym = row.symbol?.toUpperCase();
      return sym ? STABLE_SYMBOLS.has(sym) : false;
    },
  } as unknown as PriceService;
}

type Snapshot = Array<Omit<TokenListingRow, "updatedAt">>;

async function snapshot(repos: IRepositories): Promise<Snapshot> {
  const rows = await repos.tokenListings.list(1e9);
  return rows
    .sort((a, b) => (a.address < b.address ? -1 : a.address > b.address ? 1 : 0))
    .map(({ updatedAt: _u, ...rest }) => rest);
}

interface ParityRun {
  refRet: number;
  sqlRet: number;
  ref: Snapshot;
  sql: Snapshot;
}

/** Reference ("in-process") then candidate ("sql") on the SAME seeded market. */
async function runParity(m: Market, cfg: Cfg): Promise<ParityRun> {
  const { repos } = makeEnv();
  await seedMarket(repos, m);
  const stablecoins = cfg.stablecoins ?? m.stableAddresses;
  const dex = dexConfig(cfg, stablecoins);
  const price = priceStub(repos, cfg.ethUsd, stablecoins);

  await repos.tokenListings.replaceAll([LAST_GOOD]);
  const reference = new TokenListingService(repos, price, dex, "in-process");
  const refRet = await reference.refresh();
  const ref = await snapshot(repos);

  await repos.tokenListings.replaceAll([LAST_GOOD]);
  const candidate = new TokenListingService(repos, price, dex, "sql");
  const sqlRet = await candidate.refresh();
  const sql = await snapshot(repos);
  return { refRet, sqlRet, ref, sql };
}

function expectBitExact(run: ParityRun): void {
  expect(run.sqlRet).toBe(run.refRet);
  expect(run.sql).toEqual(run.ref);
}

/**
 * Config (e) only — TWO listed quotes AND floor 0, a shape production never
 * runs (LIST_QUOTE_WHITELIST is [W] and the floor is 50). Two consequences of
 * the JS's quote-major scan (all W-quoted pairs in last_ts DESC, THEN all
 * Q-quoted pairs) versus the SQL's single last_ts DESC order per base:
 *  1. the three float sums may differ in the last ULP for a base holding both
 *     kinds of pair (different summation order);
 *  2. a non-W quote pair has liquidity 0 by construction, so when a base's
 *     deepest liquidity is the tie at 0 (liquidity_usd NULL), the JS's "first
 *     deepest" is its most recent W pair while the SQL's is the most recent
 *     pair of either kind — primary_pool (and with it price_change_24h) may
 *     land on a different zero-liquidity pool. Same tie family as the
 *     equal-(liquidity, last_ts) case; only reachable with floor 0.
 * Everything else is still exact.
 */
function expectEqualUpToSummationOrder(run: ParityRun): void {
  expect(run.sqlRet).toBe(run.refRet);
  expect(run.sql.length).toBe(run.ref.length);
  for (let i = 0; i < run.ref.length; i++) {
    const a = run.ref[i];
    const b = run.sql[i];
    const { volume24hUsd: au, volume24hNative: an, liquidityUsd: al, ...aRest } = a;
    const { volume24hUsd: bu, volume24hNative: bn, liquidityUsd: bl, ...bRest } = b;
    if (aRest.primaryPool !== bRest.primaryPool) {
      // Permitted ONLY on the all-zero-liquidity tie described above.
      expect(al).toBeNull();
      expect(bl).toBeNull();
      const { primaryPool: _pa, priceChange24h: _ca, ...aCore } = aRest;
      const { primaryPool: _pb, priceChange24h: _cb, ...bCore } = bRest;
      expect(bCore).toEqual(aCore);
    } else {
      expect(bRest).toEqual(aRest);
    }
    for (const [x, y] of [[au, bu], [an, bn], [al, bl]] as Array<[number | null, number | null]>) {
      if (x === null || y === null) expect(y).toBe(x);
      else expect(Math.abs(x - y)).toBeLessThanOrEqual(Math.abs(x) * 1e-12);
    }
  }
}

// -------------------------------- configs ----------------------------------

const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8];

const A: Cfg = { listedQuotes: [W], excludeStableBases: true, minListingLiquidityUsd: 50, ethUsd: 2500 };
const B: Cfg = { listedQuotes: [W], excludeStableBases: true, minListingLiquidityUsd: 0, ethUsd: null };
const C: Cfg = { listedQuotes: [W], excludeStableBases: true, minListingLiquidityUsd: 0, ethUsd: 3000 };
const D: Cfg = { listedQuotes: [W, Q], excludeStableBases: true, minListingLiquidityUsd: 50, ethUsd: 2500 };
const E: Cfg = { listedQuotes: [W, Q], excludeStableBases: true, minListingLiquidityUsd: 0, ethUsd: 2500 };
const F: Cfg = { listedQuotes: [Q], excludeStableBases: true, minListingLiquidityUsd: 0, ethUsd: 2500 };
const G: Cfg = { listedQuotes: [], excludeStableBases: false, minListingLiquidityUsd: 100, ethUsd: 2000 };
const H: Cfg = { listedQuotes: [W], excludeStableBases: true, minListingLiquidityUsd: 64, ethUsd: 2048 };

describe("token_listings rebuild parity: SQL statement vs reference JS fold", () => {
  it.each(SEEDS)("(a) default config — quotes [W], exclude stables, floor 50 — seed %i", async (seed) => {
    const run = await runParity(genMarket(seed), A);
    expectBitExact(run);
    expect(run.sql.length).toBeGreaterThan(0);
    // Sanity on the fixture: the floor actually bites and stables are excluded.
    for (const r of run.sql) expect(r.liquidityUsd ?? 0).toBeGreaterThanOrEqual(50);
  });

  it.each(SEEDS)("(b) floor 0 without a rate — volume_usd fallback, every liquidity NULL — seed %i", async (seed) => {
    const run = await runParity(genMarket(seed), B);
    expectBitExact(run);
    for (const r of run.sql) expect(r.liquidityUsd).toBeNull();
    expect(run.sql.length).toBeGreaterThan(0);
  });

  it.each(SEEDS)("(c) floor 0 with a rate — zero-liquidity pairs kept — seed %i", async (seed) => {
    const run = await runParity(genMarket(seed), C);
    expectBitExact(run);
    // Floor 0 keeps every W-quoted pair, so zero-reserve pools count toward
    // pair_count without contributing liquidity (NULL only when ALL are zero).
    expect(run.sql.length).toBeGreaterThan(0);
  });

  it.each(SEEDS)("(d) two listed quotes [W, Q], floor 50 — seed %i", async (seed) => {
    expectBitExact(await runParity(genMarket(seed), D));
  });

  it.each(SEEDS)("(e) two listed quotes [W, Q], floor 0 — equal up to summation order — seed %i", async (seed) => {
    expectEqualUpToSummationOrder(await runParity(genMarket(seed), E));
  });

  it.each(SEEDS)("(f) only a non-W quote [Q], floor 0 — liquidity 0 everywhere — seed %i", async (seed) => {
    const run = await runParity(genMarket(seed), F);
    expectBitExact(run);
    for (const r of run.sql) expect(r.liquidityUsd).toBeNull();
  });

  it.each(SEEDS)("(g) empty whitelist + stables allowed + floor 100 (the guard test's config) — seed %i", async (seed) => {
    expectBitExact(await runParity(genMarket(seed), G));
  });

  it.each(SEEDS)("(h) floor 64 at ethUsd 2048 — the exact-$64 boundary pair is KEPT — seed %i", async (seed) => {
    const m = genMarket(seed, { boundaryPair: true, wethDecimals: 18 });
    const run = await runParity(m, H);
    expectBitExact(run);
    const row = run.sql.find((r) => r.address === BOUNDARY_BASE);
    expect(row).toBeDefined();
    expect(row!.liquidityUsd).toBe(64); // equal passes the floor (>=), on both sides
    expect(row!.pairCount).toBe(1);
  });

  it.each(SEEDS)("(i) a configured STABLECOIN_ADDRESSES base — seed %i", async (seed) => {
    const m = genMarket(seed, { configuredStableBase: true });
    const run = await runParity(m, A);
    expectBitExact(run);
    for (const a of m.stableAddresses) expect(run.sql.find((r) => r.address === a)).toBeUndefined();
  });

  it.each([6, 0])("(j) WETH decimals %i", async (dec) => {
    for (const seed of [11, 12]) {
      expectBitExact(await runParity(genMarket(seed, { wethDecimals: dec }), A));
    }
  });

  it("(k) WETH decimals 81 — rawToNumber throws→0, both sides refuse the wipe", async () => {
    const run = await runParity(genMarket(21, { wethDecimals: 81 }), A);
    expect(run.refRet).toBe(-1);
    expect(run.sqlRet).toBe(-1);
    expect(run.ref).toEqual([{ ...LAST_GOOD, updatedAt: undefined }].map(({ updatedAt: _u, ...r }) => r));
    expect(run.sql).toEqual(run.ref);
  });

  it("(l) a larger market: 400 bases / 3,000 pairs", async () => {
    const run = await runParity(genMarket(31, { nBases: 400, nPairs: 3000 }), A);
    expectBitExact(run);
    expect(run.sql.length).toBeGreaterThan(100);
  });
});

// ---------------------------- targeted fixtures ----------------------------

const TK = (i: number) => hex("bb", 100 + i);
const PA = (i: number) => hex("aa", 100 + i);

function wPair(address: string, base: string, wRaw: string, lastTs: number, wFirst = false): Pair {
  return {
    address,
    token0: wFirst ? W : base,
    token1: wFirst ? base : W,
    factory: "0xfac",
    createdBlock: 1,
    reserve0: wFirst ? wRaw : "1",
    reserve1: wFirst ? "1" : wRaw,
    version: "v2",
    sqrtPriceX96: null,
    feeTier: 3000,
    lastBlock: 1,
    lastTs,
  };
}

const ONE_WETH = "1000000000000000000";
const TWO_WETH = "2000000000000000000";

function fixtureMarket(pairs: Pair[], tokens: Token[] = [], hourly: HourlyRow[] = []): Market {
  return { tokens: [token(W, "WETH", 18), ...tokens], pairs, hourly, stableAddresses: [] };
}

const params = (over: Partial<TokenListingRebuildParams> = {}): TokenListingRebuildParams => ({
  wrappedNative: W,
  listedQuotes: [W],
  excludeStableBases: true,
  stableAddresses: [],
  stableSymbols: [...STABLE_SYMBOLS],
  ethUsd: 2500,
  minLiquidityUsd: 50,
  wethDecimals: 18,
  now: 1_700_000_000,
  ...over,
});

describe("token_listings rebuild parity: targeted fixtures", () => {
  it("equal liquidity, different last_ts → the more recently active pair is primary on both sides", async () => {
    const m = fixtureMarket(
      [wPair(PA(1), TK(1), ONE_WETH, 100), wPair(PA(2), TK(1), ONE_WETH, 200, true)],
      [token(TK(1), "ABC", 18)],
    );
    const run = await runParity(m, A);
    expectBitExact(run);
    expect(run.sql).toHaveLength(1);
    expect(run.sql[0].primaryPool).toBe(PA(2));
    expect(run.sql[0].pairCount).toBe(2);
    expect(run.sql[0].liquidityUsd).toBe(2 * 2 * 2500);
  });

  it("equal liquidity AND equal last_ts → SQL picks the lowest address; legacy picks either (the ONLY permitted divergence)", async () => {
    // JS iterates listByQuote's ORDER BY last_ts DESC with an arbitrary tie
    // order and keeps the FIRST deepest pool; the SQL breaks the tie by
    // address so the choice is deterministic across cycles (the IS DISTINCT
    // FROM guard would otherwise see a flapping primary_pool).
    const m = fixtureMarket(
      [wPair(PA(3), TK(1), ONE_WETH, 100), wPair(PA(2), TK(1), ONE_WETH, 100, true)],
      [token(TK(1), "ABC", 18)],
    );
    const run = await runParity(m, A);
    expect(run.sqlRet).toBe(run.refRet);
    expect(run.sql).toHaveLength(1);
    expect(run.sql[0].primaryPool).toBe(PA(2));
    expect([PA(2), PA(3)]).toContain(run.ref[0].primaryPool);
    const { primaryPool: _a, ...refRest } = run.ref[0];
    const { primaryPool: _b, ...sqlRest } = run.sql[0];
    expect(sqlRest).toEqual(refRest);
  });

  it("a base as token0 in one pair and token1 in another folds into ONE row with pair_count 2", async () => {
    const m = fixtureMarket(
      [wPair(PA(1), TK(1), ONE_WETH, 100, false), wPair(PA(2), TK(1), TWO_WETH, 50, true)],
      [token(TK(1), "ABC", 18)],
    );
    const run = await runParity(m, A);
    expectBitExact(run);
    expect(run.sql).toEqual([
      {
        address: TK(1),
        primaryPool: PA(2), // deeper wins over more recent
        volume24hUsd: 0,
        volume24hNative: 0,
        txns24h: 0,
        priceChange24h: null,
        liquidityUsd: (1 + 2) * 2 * 2500,
        liquidityNative: (1 + 2) * 2,
        pairCount: 2,
        lastTs: 100,
      },
    ]);
  });

  it("price change: open 0 / open NULL / close 0 → NULL; negative close → computed; unpriced deepest pool → NULL", async () => {
    const nowHour = Math.floor(Date.now() / 1000 / 3600) * 3600;
    const m = fixtureMarket(
      [
        wPair(PA(1), TK(1), ONE_WETH, 100), // open 0
        wPair(PA(2), TK(2), ONE_WETH, 100), // open NULL
        wPair(PA(3), TK(3), ONE_WETH, 100), // close 0
        wPair(PA(4), TK(4), ONE_WETH, 100), // negative close
        wPair(PA(5), TK(5), TWO_WETH, 100), // deepest, unpriced…
        wPair(PA(6), TK(5), ONE_WETH, 200), // …shallower but priced → still NULL
      ],
      [1, 2, 3, 4, 5].map((i) => token(TK(i), `T${i}`, 18)),
      [
        { pair: PA(1), hour: nowHour, volumeUsd: 1, volumeNative: 1, txCount: 1, priceOpen: 0, priceClose: 2 },
        { pair: PA(2), hour: nowHour, volumeUsd: 1, volumeNative: 1, txCount: 1, priceOpen: null, priceClose: 2 },
        { pair: PA(3), hour: nowHour, volumeUsd: 1, volumeNative: 1, txCount: 1, priceOpen: 2, priceClose: 0 },
        { pair: PA(4), hour: nowHour, volumeUsd: 1, volumeNative: 1, txCount: 1, priceOpen: 2, priceClose: -1 },
        { pair: PA(5), hour: nowHour, volumeUsd: 1, volumeNative: 1, txCount: 1, priceOpen: 0, priceClose: 0 },
        { pair: PA(6), hour: nowHour, volumeUsd: 1, volumeNative: 1, txCount: 1, priceOpen: 1, priceClose: 2 },
      ],
    );
    const run = await runParity(m, A);
    expectBitExact(run);
    const by = new Map(run.sql.map((r) => [r.address, r]));
    expect(by.get(TK(1))?.priceChange24h).toBeNull();
    expect(by.get(TK(2))?.priceChange24h).toBeNull();
    expect(by.get(TK(3))?.priceChange24h).toBeNull();
    expect(by.get(TK(4))?.priceChange24h).toBe((-1 - 2) / 2);
    expect(by.get(TK(5))?.priceChange24h).toBeNull();
    expect(by.get(TK(5))?.primaryPool).toBe(PA(5));
    expect(by.get(TK(5))?.txns24h).toBe(2);
    expect(by.get(TK(5))?.volume24hUsd).toBe(2 * 2500);
  });

  it("a dust pool under the floor contributes neither txns nor pair_count", async () => {
    const nowHour = Math.floor(Date.now() / 1000 / 3600) * 3600;
    const m = fixtureMarket(
      [wPair(PA(1), TK(1), ONE_WETH, 100), wPair(PA(2), TK(1), "1000", 200)],
      [token(TK(1), "ABC", 18)],
      [{ pair: PA(2), hour: nowHour, volumeUsd: 9, volumeNative: 9, txCount: 9, priceOpen: 1, priceClose: 2 }],
    );
    const run = await runParity(m, A);
    expectBitExact(run);
    expect(run.sql).toEqual([
      {
        address: TK(1),
        primaryPool: PA(1),
        volume24hUsd: 0,
        volume24hNative: 0,
        txns24h: 0,
        priceChange24h: null,
        liquidityUsd: 5000,
        liquidityNative: 2,
        pairCount: 1,
        lastTs: 100,
      },
    ]);
  });

  it("stablecoin bases are excluded by symbol (ASCII, lower-case, Unicode) and by configured address, never by near-misses", async () => {
    const symbols: Array<[string, boolean]> = [
      ["USDC", true],
      ["usdc", true],
      ["Dai", true],
      ["daı", true],
      ["uſdc", true],
      ["TUSD", true],
      ["USDC ", false],
      ["USDC" + "x".repeat(36), false],
      ["", false],
      ["PEPE", false],
    ];
    const tokens = symbols.map(([s], i) => token(TK(i + 1), s, 18));
    const pairs = symbols.map((_, i) => wPair(PA(i + 1), TK(i + 1), ONE_WETH, 100 + i));
    // TK(10) ("PEPE") is stable by configured address.
    const m: Market = { ...fixtureMarket(pairs, tokens), stableAddresses: [TK(10)] };
    const run = await runParity(m, A);
    expectBitExact(run);
    const listed = new Set(run.sql.map((r) => r.address));
    symbols.forEach(([, stable], i) => {
      const expected = !stable && i !== 9;
      expect(listed.has(TK(i + 1))).toBe(expected);
    });
    // With excludeStableBases off, every one of them lists on both sides.
    const run2 = await runParity(m, { ...A, excludeStableBases: false });
    expectBitExact(run2);
    expect(run2.sql).toHaveLength(symbols.length);
  });

  it("a base without a tokens row is dropped on both sides", async () => {
    const m = fixtureMarket(
      [wPair(PA(1), TK(1), ONE_WETH, 100), wPair(PA(2), TK(2), ONE_WETH, 100)],
      [token(TK(1), "ABC", 18)], // TK(2) has no row
    );
    const run = await runParity(m, A);
    expectBitExact(run);
    expect(run.sql.map((r) => r.address)).toEqual([TK(1)]);
  });

  it("key-set sweep: a token whose only pool sinks under the floor is deleted, the others stay", async () => {
    const { repos } = makeEnv();
    await seedMarket(
      repos,
      fixtureMarket(
        [wPair(PA(1), TK(1), ONE_WETH, 100), wPair(PA(2), TK(2), ONE_WETH, 100), wPair(PA(3), TK(3), ONE_WETH, 100)],
        [1, 2, 3].map((i) => token(TK(i), `T${i}`, 18)),
      ),
    );
    const first = await repos.tokenListings.rebuild(params());
    expect(first).toEqual({ rows: 3, hadCandidates: true, changed: 3, deleted: 0 });

    await repos.pairs.updateReserves(PA(2), "1", "1000", 2, 300); // TK(2) → dust
    const second = await repos.tokenListings.rebuild(params({ now: 1_700_000_100 }));
    expect(second).toEqual({ rows: 2, hadCandidates: true, changed: 2, deleted: 1 });
    expect([...(await repos.tokenListings.getMany([TK(1), TK(2), TK(3)])).keys()].sort()).toEqual([TK(1), TK(3)]);

    // Both service modes agree on the sweep, too.
    const m = fixtureMarket(
      [wPair(PA(1), TK(1), ONE_WETH, 100), wPair(PA(2), TK(2), "1000", 300), wPair(PA(3), TK(3), ONE_WETH, 100)],
      [1, 2, 3].map((i) => token(TK(i), `T${i}`, 18)),
    );
    const run = await runParity(m, A);
    expectBitExact(run);
    expect(run.sql.map((r) => r.address)).toEqual([TK(1), TK(3)]);
  });

  it("computeRows equals what rebuild wrote", async () => {
    const { repos } = makeEnv();
    await seedMarket(repos, genMarket(41));
    const p = params();
    const result = await repos.tokenListings.rebuild(p);
    expect(result.rows).toBeGreaterThan(0);
    const computed = await repos.tokenListings.computeRows(p);
    const written = (await repos.tokenListings.list(1e9)).sort((a, b) => (a.address < b.address ? -1 : 1));
    expect(computed).toEqual(written);
    expect(computed.length).toBe(result.rows);
  });
});

describe("token_listings rebuild parity: deterministic guard cases", () => {
  it("empty market → both return 0 and wipe the last-good row (the one legitimate empty write)", async () => {
    const run = await runParity(fixtureMarket([]), A);
    expect(run.refRet).toBe(0);
    expect(run.sqlRet).toBe(0);
    expect(run.ref).toEqual([]);
    expect(run.sql).toEqual([]);
  });

  it("every pair under the floor → both -1 and the last-good row survives", async () => {
    const m = fixtureMarket([wPair(PA(1), TK(1), "1000", 100)], [token(TK(1), "ABC", 18)]);
    const run = await runParity(m, A);
    expect(run.refRet).toBe(-1);
    expect(run.sqlRet).toBe(-1);
    expect(run.sql.map((r) => r.address)).toEqual([LAST_GOOD_ADDR]);
    expect(run.sql).toEqual(run.ref);
  });

  it("no rate with a positive floor → both -1 before any write", async () => {
    const m = fixtureMarket([wPair(PA(1), TK(1), ONE_WETH, 100)], [token(TK(1), "ABC", 18)]);
    const run = await runParity(m, { ...A, ethUsd: null });
    expect(run.refRet).toBe(-1);
    expect(run.sqlRet).toBe(-1);
    expect(run.sql.map((r) => r.address)).toEqual([LAST_GOOD_ADDR]);
  });

  it("a listed quote with no pairs at all → no candidates → 0 rows and the table is emptied on both sides", async () => {
    const m = fixtureMarket([wPair(PA(1), TK(1), ONE_WETH, 100)], [token(TK(1), "ABC", 18), token(N, "NNN", 18)]);
    const run = await runParity(m, { ...A, listedQuotes: [hex("dd", 99)] });
    expect(run.refRet).toBe(0);
    expect(run.sqlRet).toBe(0);
    expect(run.sql).toEqual([]);
    expect(run.ref).toEqual([]);
  });

  it("rebuild() reports rows/changed/deleted on the SQLite twin, refusing the wipe structurally", async () => {
    const { repos } = makeEnv();
    await seedMarket(repos, fixtureMarket([wPair(PA(1), TK(1), ONE_WETH, 100)], [token(TK(1), "ABC", 18)]));
    await repos.tokenListings.replaceAll([LAST_GOOD]);
    // Dust rate: the only pair is filtered, the market is nonempty → refused.
    const refused = await repos.tokenListings.rebuild(params({ ethUsd: 1e-6 }));
    expect(refused).toEqual({ rows: 0, hadCandidates: true, changed: 0, deleted: 0 });
    expect((await repos.tokenListings.getMany([LAST_GOOD_ADDR])).size).toBe(1);
    // A real rate lists the pair and sweeps the stale row.
    const ok = await repos.tokenListings.rebuild(params());
    expect(ok).toEqual({ rows: 1, hadCandidates: true, changed: 1, deleted: 1 });
    expect((await repos.tokenListings.getMany([LAST_GOOD_ADDR])).size).toBe(0);
  });
});

// ---------------------------- native liquidity -----------------------------

/**
 * The compared tuple of listingChangeTuple, read straight off a stored row:
 * the Postgres pre-filter and DO UPDATE guard skip a row exactly when this is
 * unchanged. (SQLite's twin always rewrites, so these tests assert the INPUT
 * the Postgres guard sees; the guard itself is pinned in the SQL-text tests
 * and was exercised against a real Postgres 16 — PGlite — before merging.)
 */
const CHANGE_COLUMNS = [
  "primary_pool",
  "volume_24h_usd",
  "volume_24h_native",
  "txns_24h",
  "price_change_24h",
  "liquidity_native",
  "pair_count",
  "last_ts",
] as const;

type StoredListing = Record<(typeof CHANGE_COLUMNS)[number] | "address" | "liquidity_usd" | "updated_at", unknown>;

function storedListings(env: ReturnType<typeof makeEnv>): Map<string, StoredListing> {
  const rows = env.db.db.prepare(`SELECT * FROM token_listings ORDER BY address`).all() as StoredListing[];
  return new Map(rows.map((r) => [r.address as string, r]));
}

function changeTuple(r: StoredListing): unknown[] {
  return [...CHANGE_COLUMNS.map((c) => r[c]), r.liquidity_native === null ? r.liquidity_usd : null];
}

/** 2 × WETH reserve in native units, the stored liquidity of a one-pair token. */
const native = (raw: string): number => rawToNumber(raw, 18) * 2;

const nowSec = (): number => Math.floor(Date.now() / 1000);

/** params()'s default `now` — the rebuild's updated_at, and so its stamp. */
const T = 1_700_000_000;

/**
 * The pre-change SQLite upsert, verbatim (staging before 2026-10-06): what a
 * pre-native writer does to a row — every column but liquidity_native, and no
 * rate stamp anywhere.
 */
const PRE_NATIVE_UPSERT = `
  INSERT INTO token_listings (
    address, primary_pool, volume_24h_usd, volume_24h_native, txns_24h,
    price_change_24h, liquidity_usd, pair_count, last_ts, updated_at
  ) VALUES (
    @address, @primaryPool, @volume24hUsd, @volume24hNative, @txns24h,
    @priceChange24h, @liquidityUsd, @pairCount, @lastTs, @updatedAt
  )
  ON CONFLICT(address) DO UPDATE SET
    primary_pool = excluded.primary_pool,
    volume_24h_usd = excluded.volume_24h_usd,
    volume_24h_native = excluded.volume_24h_native,
    txns_24h = excluded.txns_24h,
    price_change_24h = excluded.price_change_24h,
    liquidity_usd = excluded.liquidity_usd,
    pair_count = excluded.pair_count,
    last_ts = excluded.last_ts,
    updated_at = excluded.updated_at`;

describe("native liquidity (2026-10-06): stored in WETH units, converted at read time", () => {
  it("CHANGE_COLUMNS mirrors listingChangeTuple (the Postgres guard's tuple)", () => {
    const cols = new Set([...listingChangeTuple("t").matchAll(/t\.(\w+)/g)].map((m) => m[1]));
    expect([...cols].sort()).toEqual([...CHANGE_COLUMNS, "liquidity_usd"].sort());
  });

  it("the rebuild stores Σ 2 × WETH reserve and records the rate it valued it at, with the rows", async () => {
    const env = makeEnv();
    const { repos } = env;
    await seedMarket(
      repos,
      fixtureMarket(
        [wPair(PA(1), TK(1), ONE_WETH, 100), wPair(PA(2), TK(1), TWO_WETH, 200, true), wPair(PA(3), TK(2), "750000000000000003", 300)],
        [token(TK(1), "ABC", 18), token(TK(2), "DEF", 18)],
      ),
    );
    expect(await repos.meta.get(LISTINGS_ETH_USD_KEY)).toBeUndefined();
    await repos.tokenListings.rebuild(params({ ethUsd: 2412.37 }));

    const stored = storedListings(env);
    expect(stored.get(TK(1))?.liquidity_native).toBe(native(TWO_WETH) + native(ONE_WETH)); // last_ts DESC order
    expect(stored.get(TK(2))?.liquidity_native).toBe(native("750000000000000003"));
    // `<rate>@<now>`: the writer's own now, the very updated_at its rows carry.
    expect(await repos.meta.get(LISTINGS_ETH_USD_KEY)).toBe(`2412.37@${T}`);
    expect(stored.get(TK(1))?.updated_at).toBe(T);

    const read = await repos.tokenListings.getMany([TK(1), TK(2)]);
    for (const a of [TK(1), TK(2)]) {
      const r = read.get(a)!;
      expect(r.liquidityNative).toBe(stored.get(a)?.liquidity_native);
      // Read-time USD = native × recorded rate, bit for bit, and the stored
      // liquidity_usd (for readers that predate the column) is that same double.
      expect(Object.is(r.liquidityUsd, (r.liquidityNative as number) * 2412.37)).toBe(true);
      expect(Object.is(stored.get(a)?.liquidity_usd, r.liquidityUsd)).toBe(true);
    }
  });

  it("an ETH/USD-only move leaves every compared column of an unmoved row identical, and the read follows the rate", async () => {
    const env = makeEnv();
    const { repos } = env;
    const m = genMarket(5);
    await seedMarket(repos, m);
    // A fixed window snapshot (the service would re-derive it from the wall clock).
    const stats: PairWindowStats[] = m.pairs
      .filter((_, i) => i % 7 === 0)
      .map((p, i) => ({ pair: p.address, volumeUsd: 9, volumeNative: i % 3 === 0 ? 0 : 1.5 + i, txCount: 3, priceOpen: 1, priceClose: 1.25 }));
    await repos.pairHourly.replaceMaterialized24h(stats);

    await repos.tokenListings.rebuild(params({ ethUsd: 2500 }));
    const before = storedListings(env);
    await repos.tokenListings.rebuild(params({ ethUsd: 3100, now: 1_700_000_300 }));
    const after = storedListings(env);
    expect(await repos.meta.get(LISTINGS_ETH_USD_KEY)).toBe("3100@1700000300");

    let unmoved = 0;
    let traded = 0;
    expect([...after.keys()]).toEqual([...before.keys()]);
    for (const [address, b] of before) {
      const a = after.get(address)!;
      if (b.volume_24h_native === 0) {
        // What the Postgres guard compares is bit-identical → no row write, no lock.
        expect(changeTuple(a)).toEqual(changeTuple(b));
        unmoved++;
      } else {
        // 24h USD volume is native volume × rate: these few rows still move (tokens that traded).
        expect(a.volume_24h_usd).not.toBe(b.volume_24h_usd);
        expect(a.liquidity_native).toBe(b.liquidity_native);
        traded++;
      }
    }
    expect(unmoved).toBeGreaterThan(traded);
    expect(traded).toBeGreaterThan(0);

    for (const r of await repos.tokenListings.list(1e9)) {
      if (r.liquidityNative === null) expect(r.liquidityUsd).toBeNull();
      else expect(Object.is(r.liquidityUsd, r.liquidityNative * 3100)).toBe(true);
    }
  });

  it.each([1, 2, 3, 4])("read-time USD is native × the recorded rate — the very rows computeRows reports — seed %i", async (seed) => {
    const { repos } = makeEnv();
    await seedMarket(repos, genMarket(seed, { wethDecimals: 18 }));
    const p = params({ ethUsd: 2412.37, minLiquidityUsd: 50 });
    expect((await repos.tokenListings.rebuild(p)).rows).toBeGreaterThan(0);
    const written = (await repos.tokenListings.list(1e9)).sort((a, b) => (a.address < b.address ? -1 : 1));
    for (const r of written) {
      expect(r.liquidityNative).not.toBeNull(); // floor 50 > 0: every listed row has liquidity
      expect(Object.is(r.liquidityUsd, (r.liquidityNative as number) * 2412.37)).toBe(true);
    }
    expect(await repos.tokenListings.computeRows(p)).toEqual(written);
  });

  it("ordering and liquidity floors are unchanged under one rate (vs the pre-change Σ native·rate)", async () => {
    // Independent oracle: the pre-2026-10-06 per-token USD, Σ (2·reserve)·rate
    // in last_ts DESC order, straight from the fixture's reserves.
    const rng = mulberry32(77);
    const rate = 2412.37;
    const pairs: Pair[] = [];
    const tokens: Token[] = [];
    const oldUsd = new Map<string, number>();
    let ts = 1_000;
    for (let i = 1; i <= 60; i++) {
      tokens.push(token(TK(i), `T${i}`, 18));
      const k = 1 + Math.floor(rng() * 5);
      const mine: Array<{ raw: string; lastTs: number }> = [];
      for (let j = 0; j < k; j++) {
        const raw = digits(rng, 17 + Math.floor(rng() * 6)); // 0.1 .. 100k WETH: all clear the $50 floor
        ts += 1 + Math.floor(rng() * 5);
        pairs.push(wPair(hex("aa", 1000 + pairs.length), TK(i), raw, ts, rng() < 0.5));
        mine.push({ raw, lastTs: ts });
      }
      mine.sort((a, b) => b.lastTs - a.lastTs);
      oldUsd.set(TK(i), mine.reduce((acc, x) => acc + native(x.raw) * rate, 0));
    }
    const { repos } = makeEnv();
    await seedMarket(repos, fixtureMarket(pairs, tokens));
    await repos.tokenListings.rebuild(params({ ethUsd: rate }));

    const byLiq = await repos.tokenListings.list(1e9, "liquidity");
    expect(byLiq).toHaveLength(60);
    const oldOrder = [...oldUsd.entries()].sort((a, b) => b[1] - a[1]).map(([a]) => a);
    expect(byLiq.map((r) => r.address)).toEqual(oldOrder);
    for (let i = 1; i < byLiq.length; i++) {
      expect(byLiq[i - 1].liquidityUsd as number).toBeGreaterThanOrEqual(byLiq[i].liquidityUsd as number);
    }
    for (const r of byLiq) {
      const old = oldUsd.get(r.address)!;
      const now = r.liquidityUsd as number;
      // Σ(native·rate) vs (Σ native)·rate: the last ULP or two, exact for one pool.
      expect(Math.abs(now - old)).toBeLessThanOrEqual(4 * Number.EPSILON * old);
      if (r.pairCount === 1) expect(now).toBe(old);
    }
    // A USD floor (AnalyticsService's `(liquidityUsd ?? 0) >= floor`) selects
    // the same tokens at round thresholds and at every one-pool token's exact value.
    const thresholds = [50, 1_000, 10_000, 100_000, 1_000_000];
    for (const r of byLiq) if (r.pairCount === 1) thresholds.push(oldUsd.get(r.address)!);
    for (const t of thresholds) {
      const keptNow = byLiq.filter((r) => (r.liquidityUsd ?? 0) >= t).map((r) => r.address);
      const keptOld = oldOrder.filter((a) => oldUsd.get(a)! >= t);
      expect(keptNow).toEqual(keptOld);
    }
  });

  it("before the first rebuild records a rate, rows read back their stored USD (the transition)", async () => {
    const { repos } = makeEnv();
    await seedMarket(repos, fixtureMarket([wPair(PA(1), TK(1), ONE_WETH, 100)], [token(TK(1), "ABC", 18)]));
    // A row as the pre-change rebuild left it: USD only, no native value, no rate recorded.
    await repos.tokenListings.replaceAll([{ ...LAST_GOOD, address: TK(1), primaryPool: PA(1) }]);
    expect(await repos.meta.get(LISTINGS_ETH_USD_KEY)).toBeUndefined();
    expect((await repos.tokenListings.getMany([TK(1)])).get(TK(1))?.liquidityUsd).toBe(4_000);
    // The next rebuild fills the native value and the rate together.
    await repos.tokenListings.rebuild(params());
    const r = (await repos.tokenListings.getMany([TK(1)])).get(TK(1));
    expect(r?.liquidityNative).toBe(2);
    expect(r?.liquidityUsd).toBe(2 * 2500);
  });

  it("rows the stamping statement wrote (updated_at = stamp) read native × the stamped rate — pins <=", async () => {
    const env = makeEnv();
    const { repos } = env;
    await seedMarket(repos, fixtureMarket([wPair(PA(1), TK(1), ONE_WETH, 100)], [token(TK(1), "ABC", 18)]));
    await repos.tokenListings.rebuild(params({ ethUsd: 2500 }));
    expect(storedListings(env).get(TK(1))?.updated_at).toBe(T);
    expect(await repos.meta.get(LISTINGS_ETH_USD_KEY)).toBe(`2500@${T}`);
    // Make the stored column disagree, so only the native path can answer 5,000.
    env.db.db.prepare(`UPDATE token_listings SET liquidity_usd = 1`).run();
    expect((await repos.tokenListings.getMany([TK(1)])).get(TK(1))?.liquidityUsd).toBe(2 * 2500);
  });

  it("an outage — rebuilds skipped for days — keeps every row on native × the last good rate, one uniform rate", async () => {
    // The degraded-pricing guard skips every rebuild while the ETH/USD
    // reference is unavailable (node frozen or deep in catch-up, six times
    // since mid-September, sometimes for days). Nothing writes, so nothing is
    // re-dated, and the last stamp keeps vouching for every row — no age limit.
    const env = makeEnv();
    const { repos } = env;
    const raws = [ONE_WETH, TWO_WETH, "750000000000000003"];
    await seedMarket(
      repos,
      fixtureMarket(raws.map((raw, i) => wPair(PA(i + 1), TK(i + 1), raw, 100 + i)), [1, 2, 3].map((i) => token(TK(i), `T${i}`, 18))),
    );
    const lastGood = nowSec() - 3 * 86_400;
    await repos.tokenListings.rebuild(params({ ethUsd: 2500, now: lastGood }));
    // On the live store each dormant row's stored USD is valued at the rate of
    // ITS last change, weeks apart from row to row; the rows predate the stamp.
    const staleRates = [1800, 2900, 3300];
    raws.forEach((raw, i) =>
      env.db.db
        .prepare(`UPDATE token_listings SET liquidity_usd = ?, updated_at = ? WHERE address = ?`)
        .run(native(raw) * staleRates[i], lastGood - (i + 1) * 7 * 86_400, TK(i + 1)),
    );
    const read = await repos.tokenListings.getMany([TK(1), TK(2), TK(3)]);
    raws.forEach((raw, i) => expect(read.get(TK(i + 1))?.liquidityUsd).toBe(native(raw) * 2500));
  });

  it("rollback reproduced: rows a pre-native writer rewrote read its fresh USD at once, untouched rows native × rate, and the native writer's return re-covers all", async () => {
    const env = makeEnv();
    const { repos } = env;
    await seedMarket(
      repos,
      fixtureMarket([wPair(PA(1), TK(1), ONE_WETH, 100), wPair(PA(2), TK(2), ONE_WETH, 100)], [token(TK(1), "ABC", 18), token(TK(2), "DEF", 18)]),
    );
    const T1 = T;
    await repos.tokenListings.rebuild(params({ ethUsd: 2500, now: T1 }));
    // TK(2) as the Postgres guard leaves an unmoved row: last written by an
    // earlier rebuild, at that rebuild's rate (2,000), before the stamp.
    env.db.db
      .prepare(`UPDATE token_listings SET liquidity_usd = ?, updated_at = ? WHERE address = ?`)
      .run(2 * 2000, T1 - 300, TK(2));
    const read = async (a: string) => (await repos.tokenListings.getMany([a])).get(a)?.liquidityUsd;

    // A pre-native indexer takes over (rolled back alone, or a deploy whose
    // nodebox step failed): TK(1)'s pool grows to 2 WETH, so its USD moves and
    // that writer rewrites the row — liquidity_usd and updated_at, never
    // liquidity_native nor the stamp. TK(2)'s USD did not move: untouched.
    const T2 = T1 + 300;
    await repos.pairs.updateReserves(PA(1), "1", TWO_WETH, 2, T2);
    env.db.db.prepare(PRE_NATIVE_UPSERT).run({
      address: TK(1), primaryPool: PA(1), volume24hUsd: 0, volume24hNative: 0, txns24h: 0,
      priceChange24h: null, liquidityUsd: 4 * 2500, pairCount: 1, lastTs: T2, updatedAt: T2,
    });
    // The rewritten row reads the writer's fresh 10,000 at once — not the frozen 2 × 2500…
    expect(await read(TK(1))).toBe(4 * 2500);
    // …and the untouched one still reads native × the stamped rate, not its stored 4,000.
    expect(await read(TK(2))).toBe(2 * 2500);

    // The native writer returns: natives refreshed, everything re-stamped and native × rate again.
    const T3 = T2 + 300;
    await repos.tokenListings.rebuild(params({ ethUsd: 3000, now: T3 }));
    expect(await repos.meta.get(LISTINGS_ETH_USD_KEY)).toBe(`3000@${T3}`);
    expect((await repos.tokenListings.getMany([TK(1)])).get(TK(1))?.liquidityNative).toBe(4);
    expect(await read(TK(1))).toBe(4 * 3000);
    expect(await read(TK(2))).toBe(2 * 3000);
  });

  it("a stamp absurdly in the future (beyond a day) is garbage — stored USD; a few minutes ahead still converts", async () => {
    const env = makeEnv();
    const { repos } = env;
    await seedMarket(repos, fixtureMarket([wPair(PA(1), TK(1), ONE_WETH, 100)], [token(TK(1), "ABC", 18)]));
    await repos.tokenListings.rebuild(params({ ethUsd: 2500, now: nowSec() - 60 }));
    env.db.db.prepare(`UPDATE token_listings SET liquidity_usd = 1`).run(); // only the stored path answers 1
    const read = async () => (await repos.tokenListings.getMany([TK(1)])).get(TK(1))?.liquidityUsd;
    // Writer-host clock drift must never switch readers to stored USD…
    await repos.meta.set(LISTINGS_ETH_USD_KEY, `3000@${nowSec() + 300}`);
    expect(await read()).toBe(2 * 3000);
    // …only an absurd stamp does.
    await repos.meta.set(LISTINGS_ETH_USD_KEY, `3000@${nowSec() + LISTINGS_STAMP_MAX_FUTURE_SEC + 3600}`);
    expect(await read()).toBe(1);
  });

  it("an unusable recorded rate falls back to the stored USD instead of breaking the read", async () => {
    const { repos } = makeEnv();
    await seedMarket(repos, fixtureMarket([wPair(PA(1), TK(1), ONE_WETH, 100)], [token(TK(1), "ABC", 18)]));
    await repos.tokenListings.rebuild(params({ ethUsd: 2500 })); // updated_at = T, stored 2 × 2500
    const read = async () => (await repos.tokenListings.getMany([TK(1)])).get(TK(1))?.liquidityUsd;
    await repos.meta.set(LISTINGS_ETH_USD_KEY, `3000@${T}`);
    expect(await read()).toBe(2 * 3000);
    // Garbage, a missing or mangled stamp, out-of-range and extreme rates (the
    // last two would overflow / underflow native × rate), an absurd stamp: the stored value.
    for (const bad of [
      "garbage", "", "3000", "3000@", "3000@abc", `-1@${T}`, `NaN@${T}`, `Infinity@${T}`,
      `0@${T}`, `1e999@${T}`, `1e306@${T}`, `1000000001@${T}`, `5e-324@${T}`, `0.0000009@${T}`,
      `3000@${nowSec() + LISTINGS_STAMP_MAX_FUTURE_SEC + 3600}`,
    ]) {
      await repos.meta.set(LISTINGS_ETH_USD_KEY, bad);
      expect(await read()).toBe(2 * 2500);
    }
  });

  it("while natives are still NULL the liquidity sort follows the stored USD, not an arbitrary window", async () => {
    const { repos } = makeEnv();
    // Rows as the pre-change rebuild left them, inserted in an order unrelated to their USD.
    await repos.tokenListings.replaceAll([
      { ...LAST_GOOD, address: TK(1), liquidityUsd: 500 },
      { ...LAST_GOOD, address: TK(2), liquidityUsd: 9_000 },
      { ...LAST_GOOD, address: TK(3), liquidityUsd: 70 },
    ]);
    expect((await repos.tokenListings.list(2, "liquidity")).map((r) => r.address)).toEqual([TK(2), TK(1)]);
  });

  it("rows without a native value sort last (NULLS LAST), however large their stored USD", async () => {
    const { repos } = makeEnv();
    // Two native rows and two native-less ones (an old writer's inserts during
    // a rollback), one of them with the largest USD of all.
    await repos.tokenListings.replaceAll(
      [
        { ...LAST_GOOD, address: TK(1), liquidityNative: 1, liquidityUsd: 2_500 },
        { ...LAST_GOOD, address: TK(2), liquidityNative: 3, liquidityUsd: 7_500 },
        { ...LAST_GOOD, address: TK(3), liquidityNative: null, liquidityUsd: 9_000_000 },
        { ...LAST_GOOD, address: TK(4), liquidityNative: null, liquidityUsd: 100 },
      ],
      2500,
    );
    expect((await repos.tokenListings.list(10, "liquidity")).map((r) => r.address)).toEqual([TK(2), TK(1), TK(3), TK(4)]);
  });

  it("a refused rebuild moves neither the rows nor the rate; a no-rate floor-0 rebuild records none", async () => {
    const env = makeEnv();
    const { repos } = env;
    await seedMarket(repos, fixtureMarket([wPair(PA(1), TK(1), ONE_WETH, 100)], [token(TK(1), "ABC", 18)]));
    await repos.tokenListings.rebuild(params({ ethUsd: 2500 }));
    const before = storedListings(env);
    const rateBefore = await repos.meta.get(LISTINGS_ETH_USD_KEY);
    expect(rateBefore).toBe(`2500@${T}`);

    // Dust rate: the only pair falls under the floor in a nonempty market → refused.
    expect(await repos.tokenListings.rebuild(params({ ethUsd: 1e-6, now: T + 300 }))).toEqual({ rows: 0, hadCandidates: true, changed: 0, deleted: 0 });
    expect(storedListings(env)).toEqual(before);
    expect(await repos.meta.get(LISTINGS_ETH_USD_KEY)).toBe(rateBefore); // nor re-stamped

    // No rate with floor 0 (the guard lets it run): liquidity NULL exactly as
    // before the native column, and no rate is recorded over the last one.
    await repos.tokenListings.rebuild(params({ ethUsd: null, minLiquidityUsd: 0, now: T + 600 }));
    const r = (await repos.tokenListings.getMany([TK(1)])).get(TK(1));
    expect(r?.liquidityUsd).toBeNull();
    expect(r?.liquidityNative).toBeNull();
    expect(await repos.meta.get(LISTINGS_ETH_USD_KEY)).toBe(rateBefore);
  });
});

describe("SQLite UDF plumbing: nest_raw_to_number is rawToNumber under Object.is", () => {
  it("agrees on binary midpoints, ±1 wei, and every throw→0 input", () => {
    const { db } = makeEnv();
    const stmt = db.db.prepare(`SELECT nest_raw_to_number(?, ?) AS v`);
    const inputs: Array<[string, number]> = [];
    // (2^k + 2^(k-53)) · 10^18 and ±1 wei — the exact halfway points where a
    // double-rounded conversion (numeric division or float division) flips.
    for (let k = 1; k <= 60; k += 3) {
      const mid = (2n ** BigInt(k) + 2n ** BigInt(Math.max(k - 53, 0))) * 10n ** 18n;
      for (const d of [-1n, 0n, 1n]) inputs.push([(mid + d).toString(), 18]);
    }
    for (const raw of ["", "0", "0x10", " 12 ", "-5", "1.5", "1e18", "abc", "9".repeat(155), "1" + "0".repeat(160)]) {
      inputs.push([raw, 18]);
    }
    for (const d of [18.5, 81, -1, 0, 6]) inputs.push(["123456789012345678901234567890", d]);
    for (const [raw, d] of inputs) {
      const got = (stmt.get(raw, d) as { v: number | null }).v;
      const want = rawToNumber(raw, d);
      // SQLite has no NaN/±Infinity storage; rawToNumber never returns them
      // for these inputs, so plain Object.is is the right comparison.
      expect(Object.is(got, want)).toBe(true);
    }
  });

  it("nest_js_upper and nest_seq_sum behave like JS, not like SQLite's built-ins", () => {
    const { db } = makeEnv();
    expect((db.db.prepare(`SELECT nest_js_upper('daı') AS v`).get() as { v: string }).v).toBe("DAI");
    expect((db.db.prepare(`SELECT nest_js_upper('uſdc') AS v`).get() as { v: string }).v).toBe("USDC");
    expect((db.db.prepare(`SELECT upper('daı') AS v`).get() as { v: string }).v).not.toBe("DAI");
    db.db.exec(`CREATE TEMP TABLE s(o INTEGER, x REAL)`);
    db.db.prepare(`INSERT INTO s VALUES (1, 1e16), (2, 1), (3, 1), (4, -1e16)`).run();
    // JS sequential: ((1e16 + 1) + 1) + -1e16 = 0; Kahan-Babuska SUM = 2.
    expect((db.db.prepare(`SELECT nest_seq_sum(x ORDER BY o) AS v FROM s`).get() as { v: number }).v).toBe(0);
    expect((db.db.prepare(`SELECT SUM(x) AS v FROM s`).get() as { v: number }).v).toBe(2);
    // NULLs contribute 0, like `?? 0`.
    db.db.prepare(`INSERT INTO s VALUES (5, NULL)`).run();
    expect((db.db.prepare(`SELECT nest_seq_sum(x ORDER BY o) AS v FROM s`).get() as { v: number }).v).toBe(0);
  });
});
