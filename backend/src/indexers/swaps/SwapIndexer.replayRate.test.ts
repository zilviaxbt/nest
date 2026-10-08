import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

import { AnalyticsService } from "../../api/AnalyticsService";
import type { ISwapRepository } from "../../interfaces";
import { HistoricalNativeUsd, KNOWN_STABLECOIN_ADDRESSES, PriceService, type UnstoredTrade } from "../../pricing";
import { CandleRollupService } from "../../services/CandleRollupService";
import { ClampPnlRollupService } from "../../services/ClampPnlRollupService";
import { PairService } from "../../services/PairService";
import { TokenListingService } from "../../services/TokenListingService";
import { TraderRollupService } from "../../services/TraderRollupService";
import { VolumeRollupService } from "../../services/VolumeRollupService";
import { NoopLogger, makeEnv } from "../../test/kit";
import type { DecodedEvent, DexConfig, LaunchConfig, Pair } from "../../types";
import { createFeatureIndexers } from "..";
import { v4SyntheticAddress } from "../v4/v4Identity";
import { SwapIndexer } from "./SwapIndexer";

/**
 * A gap replay of an old range, end to end (pricing design b1', section 5):
 * the native/USD reference's stored state lies days in the replayed trades'
 * future, so PriceService leaves their rate to the flush, and the flush
 * values them at their own time's rate, HistoricalNativeUsd's rule over the
 * stored reference trades and the window's own. The real PriceService,
 * HistoricalNativeUsd and rollups run over an in-memory SQLite store.
 */

const WETH = "0x0bd7d308f8e1639fab988df18a8011f41eacad73";
const USDG = KNOWN_STABLECOIN_ADDRESSES[0];
const TOK = "0x0abc000000000000000000000000000000000000"; // below WETH: TOK/WETH has WETH as token1
const X = "0x1234000000000000000000000000000000000000"; // below USDG: X/USDG has USDG as token1
const FACTORY = "0xfac0000000000000000000000000000000000000";
const REF = "0xa000000000000000000000000000000000000001"; // WETH/USDG: the native/USD reference
const TW = "0xa000000000000000000000000000000000000004"; // TOK/WETH
const QUIET = "0xa000000000000000000000000000000000000005"; // TOK/WETH, untouched since before the range
const XU = "0xa000000000000000000000000000000000000002"; // X/USDG
const TRADER_A = `0x${"a1".repeat(20)}`;
const TRADER_C = `0x${"c3".repeat(20)}`;
const TRADER_D = `0x${"d4".repeat(20)}`;
const E18 = 10n ** 18n;
const E6 = 10n ** 6n;
const NOW = Math.floor(Date.now() / 1000);
/** The replayed range: ten days ago, on an hour boundary so its trades share every bucket. */
const T0 = Math.floor((NOW - 10 * 86_400) / 3_600) * 3_600;

/** A v2 pool of the trusted factory, stored after its trade at `lastBlock` / `lastTs`. */
function pool(
  address: string,
  token0: string,
  token1: string,
  reserve0: bigint,
  reserve1: bigint,
  lastTs: number,
  lastBlock = 1_000_000,
): Pair {
  return {
    address,
    token0,
    token1,
    factory: FACTORY,
    createdBlock: 1,
    reserve0: reserve0.toString(),
    reserve1: reserve1.toString(),
    version: "v2",
    sqrtPriceX96: null,
    feeTier: 3000,
    lastBlock,
    lastTs,
  };
}

/** As the live tail left them a minute ago: the reference at 2,500 USD per WETH. */
const REF_TODAY = pool(REF, WETH, USDG, 10n * E18, 25_000n * E6, NOW - 60);
/** A WETH pool that has traded since the range (its row is today's). */
const TW_TODAY = pool(TW, TOK, WETH, 1_000n * E18, 1n * E18, NOW - 60);
/** A WETH pool last stored before the range and quiet since: its row is the pool the range's trades met. */
const QUIET_BEFORE = pool(QUIET, TOK, WETH, 1_000n * E18, 1n * E18, T0 - 100, 99);
/** X/USDG as of today, at 2.5 USDG per X. */
const XU_TODAY = pool(XU, X, USDG, 10_000n * E18, 25_000n * E6, NOW - 60);
const POOLS = [REF_TODAY, TW_TODAY, QUIET_BEFORE, XU_TODAY];

/** A V2 Swap log at `block` and chain time `ts`. */
function v2Swap(
  contract: string,
  block: number,
  ts: number,
  trader: string,
  legs: { amount0In: bigint; amount1In: bigint; amount0Out: bigint; amount1Out: bigint },
  logIndex = 0,
): DecodedEvent {
  return {
    abi: "UniswapV2Pair",
    event: "Swap",
    contract,
    block,
    ts,
    txHash: `0x${block.toString(16).padStart(62, "0")}${logIndex.toString(16).padStart(2, "0")}`,
    logIndex,
    args: { ...legs, sender: trader, to: trader },
  } as unknown as DecodedEvent;
}

/** The reference trades: 1 WETH sold for `usdg` USDG, a rate of `usdg` USD per WETH. */
const refTrade = (block: number, ts: number, usdg: bigint) =>
  v2Swap(REF, block, ts, TRADER_D, { amount0In: E18, amount1In: 0n, amount0Out: 0n, amount1Out: usdg * E6 });
/** 100 TOK bought for 0.1 WETH on `contract` (0.001 WETH per TOK). */
const buyTok = (contract: string, block: number, ts: number, trader = TRADER_C, logIndex = 0) =>
  v2Swap(contract, block, ts, trader, { amount0In: 0n, amount1In: E18 / 10n, amount0Out: 100n * E18, amount1Out: 0n }, logIndex);
/** 100 X bought for 250 USDG (2.5 USDG per X). */
const buyX = (block: number, ts: number) =>
  v2Swap(XU, block, ts, TRADER_A, { amount0In: 0n, amount1In: 250n * E6, amount0Out: 100n * E18, amount1Out: 0n });

/**
 * A window like those the W2 replay drains: the reference trades at 2,400,
 * 2,410 and 2,420 in its first ten seconds, then the swaps the rate is for.
 */
const WINDOW: DecodedEvent[] = [
  refTrade(100, T0, 2_400n),
  refTrade(105, T0 + 5, 2_410n),
  refTrade(110, T0 + 10, 2_420n),
  buyTok(QUIET, 112, T0 + 12),
  buyTok(TW, 113, T0 + 13, TRADER_A),
  buyX(114, T0 + 14),
];

/**
 * A fresh store holding the tokens and `pools`, with the real services over
 * it. `historical: false` builds the indexer without a rate source, as it
 * was wired before this change.
 * `reads` counts the rate source's calls and the reference reads under it.
 */
async function setup(
  opts: { pools?: readonly Pair[]; historical?: boolean; v4Managers?: string[]; failReads?: number; viaFactory?: boolean } = {},
) {
  const env = makeEnv();
  for (const [address, symbol, decimals] of [
    [WETH, "WETH", 18],
    [USDG, "USDG", 6],
    [TOK, "TOK", 18],
    [X, "XXX", 18],
  ] as const) {
    await env.repos.tokens.upsert({ address, symbol, name: symbol, decimals, totalSupply: "0", firstSeenBlock: 1 });
  }
  for (const p of opts.pools ?? POOLS) await env.repos.pairs.upsert(p);

  const prices = new PriceService(env.repos.pairs, env.repos.tokens, {
    wrappedNative: WETH,
    stablecoins: [],
    trustedFactories: [FACTORY],
    minLiquidityNative: 0,
  } as never);
  const pairService = new PairService(
    env.repos.pairs,
    { ensure: async () => undefined } as never,
    {} as never,
    new NoopLogger(),
    { trustedFactories: [FACTORY], mode: "observe" },
  );
  const reads = { ratesAt: 0, priceTrail: 0, spans: [] as number[][] };
  let failReads = opts.failReads ?? 0;
  const trail: Pick<ISwapRepository, "priceTrail"> = {
    priceTrail: async (pair, span, o) => {
      reads.priceTrail += 1;
      if (failReads > 0) {
        failReads -= 1;
        throw new Error("statement timeout");
      }
      return env.repos.swaps.priceTrail(pair, span, o);
    },
  };
  const rates = new HistoricalNativeUsd({ referencePool: (atTs) => prices.nativeUsdReferencePool(atTs), swaps: trail });
  const counted = {
    ratesAt: (ts: readonly number[], unstored?: readonly UnstoredTrade[]) => {
      reads.ratesAt += 1;
      reads.spans.push([...ts]);
      return rates.ratesAt(ts, unstored);
    },
  };
  const historicalRates = opts.historical === false ? undefined : counted;
  const rollups = {
    candleRollup: new CandleRollupService(env.repos.candles),
    volumeRollup: new VolumeRollupService(env.repos.pairHourly),
    traderRollup: new TraderRollupService(env.repos.traderStats, env.repos.pairs, WETH),
    clampPnl: new ClampPnlRollupService(),
  };
  const indexer = opts.viaFactory
    ? createFeatureIndexers({
        repositories: env.repos,
        pairService,
        priceService: prices,
        ...rollups,
        wrappedNative: WETH,
        v4PoolManagers: opts.v4Managers ?? [],
        historicalRates,
        logger: new NoopLogger(),
      }).find((i): i is SwapIndexer => i instanceof SwapIndexer)!
    : new SwapIndexer(
        pairService,
        prices,
        env.repos,
        rollups.candleRollup,
        rollups.volumeRollup,
        rollups.traderRollup,
        undefined,
        new NoopLogger(),
        WETH,
        opts.v4Managers ?? [],
        rollups.clampPnl,
        historicalRates,
      );

  const q = (sql: string) => env.db.db.prepare(sql).all() as Array<Record<string, unknown>>;
  /** HistoricalNativeUsd over the store as it is now, with nothing held back. */
  const storedRate = async (ts: number) =>
    (await new HistoricalNativeUsd({ referencePool: (atTs) => prices.nativeUsdReferencePool(atTs), swaps: env.repos.swaps }).ratesAt([ts])).get(ts) ?? null;
  const pnl = () =>
    new Map(
      (env.db.db.prepare("SELECT * FROM trader_pnl").all() as Array<Record<string, unknown> & { trader: string; token: string }>).map(
        (r) => [`${r.trader}|${r.token}`, r] as const,
      ),
    );
  return { env, prices, indexer, reads, q, storedRate, pnl };
}

/** `events` handled and flushed as one batch. */
async function ingest(events: readonly DecodedEvent[], opts: Parameters<typeof setup>[0] = {}) {
  const s = await setup(opts);
  for (const e of events) await s.indexer.handleEvent(e);
  await s.indexer.flush();
  return s;
}

/**
 * The trader seed's own accounting (scripts/seed-trader-pnl.mjs) over the
 * archive rows a flush wrote, as SwapIndexer.stableQuoted.test.ts runs it.
 */
function seedAccumulate(archive: Array<Record<string, unknown>>, pools: readonly Pair[]): Map<string, Record<string, number>> {
  const script = readFileSync(resolve(__dirname, "../../../scripts/seed-trader-pnl.mjs"), "utf8");
  const rule = /const base = ([^;]+);/.exec(script)?.[1];
  const from = script.indexOf("function apply(row)");
  const to = script.indexOf("/** Walk chronologically");
  if (!rule || from < 0 || to < from) throw new Error("seed-trader-pnl.mjs no longer has the shape this test reads");
  const poolToken = new Map(
    pools.map((p) => [p.address, runInNewContext(rule, { t0: p.token0, t1: p.token1, WNATIVE: WETH }) as string]),
  );
  const acc = new Map<string, Record<string, number>>();
  const apply = runInNewContext(`${script.slice(from, to)}; apply`, { acc, poolToken, dirty: null, unmappedPools: 0 }) as (
    row: Record<string, unknown>,
  ) => void;
  for (const row of archive) apply(row);
  return acc;
}

/** The rate the window's swaps at T0 + 12..14 trade at: the median of 2,400, 2,410 and 2,420. */
const WINDOW_RATE = 2_410;

describe("SwapIndexer flush of a gap replay: swaps valued at their own time's ETH/USD rate (b1')", () => {
  it("values a replayed window at the rate its own reference trades set, the rate HistoricalNativeUsd reads once they are stored", async () => {
    const { q, storedRate } = await ingest(WINDOW);
    const rows = q("SELECT block, pair, price, price_usd, amount_native, amount_usd, ts FROM swaps ORDER BY block");
    const byBlock = new Map(rows.map((r) => [r.block, r]));
    // The rate at the swap's own time, read over the final store, is the one it was valued at.
    const rate = await storedRate(T0 + 12);
    expect(rate).toBeCloseTo(WINDOW_RATE, 9);
    const quiet = byBlock.get(112)!;
    expect(quiet.amount_usd).toBe((quiet.amount_native as number) * rate!);
    expect(quiet.price_usd).toBe((quiet.price as number) * rate!);
    expect(quiet.amount_usd).toBeCloseTo(241, 9);
    expect(quiet.price_usd).toBeCloseTo(2.41, 12);
    // Each reference trade is valued at the rate of its own moment, itself included.
    for (const block of [100, 105, 110]) {
      const r = byBlock.get(block)!;
      expect(r.amount_usd).toBe((r.amount_native as number) * (await storedRate(r.ts as number))!);
    }
    expect(byBlock.get(100)!.amount_usd).toBeCloseTo(2_400, 6);
    // Not today's 2,500.
    expect(byBlock.get(110)!.amount_usd).toBeCloseTo(WINDOW_RATE, 6);
  });

  it("writes the same figures to the archive and to every rollup the flush feeds", async () => {
    const { q, pnl } = await ingest(WINDOW);
    const swaps = q("SELECT block, log_index, amount_usd, amount_native, price_usd FROM swaps ORDER BY block");
    const archive = q("SELECT block, log_index, amount_usd, amount_native, price_usd FROM swap_archive ORDER BY block");
    expect(archive).toEqual(swaps);
    expect(q(`SELECT open, high, low, close, volume FROM candles WHERE pair = '${QUIET}' AND interval_sec = 60`)).toEqual([
      { open: 0.001 * WINDOW_RATE, high: 0.001 * WINDOW_RATE, low: 0.001 * WINDOW_RATE, close: 0.001 * WINDOW_RATE, volume: 0.1 * WINDOW_RATE },
    ]);
    const hourly = new Map(q("SELECT pair, volume_usd, volume_native FROM pair_hourly").map((r) => [r.pair, r]));
    expect(hourly.get(QUIET)).toEqual({ pair: QUIET, volume_usd: 0.1 * WINDOW_RATE, volume_native: 0.1 });
    expect(q(`SELECT trader, buy_volume_usd FROM pair_trader_stats WHERE pair = '${QUIET}'`)).toEqual([
      { trader: TRADER_C, buy_volume_usd: 0.1 * WINDOW_RATE },
    ]);
    expect(pnl().get(`${TRADER_C}|${TOK}`)).toMatchObject({
      bought_usd: 0.1 * WINDOW_RATE,
      bought_qty: 100,
      position_qty: 100,
      trade_count: 1,
      priced_trade_count: 1,
    });
  });

  it("keeps seed/live parity: the seed's own accounting over the replay's archive equals the live trader_pnl", async () => {
    const { q, pnl } = await ingest(WINDOW);
    const seeded = seedAccumulate(
      q("SELECT trader, pair, side, amount_usd, price_usd, ts, block FROM swap_archive ORDER BY block, log_index"),
      POOLS,
    );
    const live = pnl();
    expect([...seeded.keys()].sort()).toEqual([...live.keys()].sort());
    for (const [key, r] of live) {
      const s = seeded.get(key)!;
      expect([s.boughtQty, s.boughtUsd, s.soldQty, s.soldUsd, s.positionQty, s.realizedPnl, s.tradeCount, s.pricedTradeCount]).toEqual([
        r.bought_qty,
        r.bought_usd,
        r.sold_qty,
        r.sold_usd,
        r.position_qty,
        r.realized_pnl,
        r.trade_count,
        r.priced_trade_count,
      ]);
    }
    // The replayed buy scored: it has a USD price at its own time's rate.
    expect(live.get(`${TRADER_C}|${TOK}`)?.priced_trade_count).toBe(1);
  });

  it("leaves a replayed swap with no reference trade in the 900 s before it unpriced, as it was", async () => {
    const lonely = [refTrade(100, T0 - 901, 2_400n), buyTok(QUIET, 112, T0)];
    const { q, pnl } = await ingest(lonely);
    expect(q(`SELECT price, price_usd, amount_native, amount_usd FROM swaps WHERE pair = '${QUIET}'`)).toEqual([
      { price: 0.001, price_usd: null, amount_native: 0.1, amount_usd: null },
    ]);
    expect(q(`SELECT COUNT(*) AS n FROM candles WHERE pair = '${QUIET}'`)).toEqual([{ n: 0 }]);
    expect(pnl().get(`${TRADER_C}|${TOK}`)).toMatchObject({ trade_count: 1, priced_trade_count: 0 });
    // The reference trade 901 s earlier is still valued at its own moment.
    expect(q(`SELECT amount_usd FROM swaps WHERE pair = '${REF}'`)).toEqual([{ amount_usd: 2_400 }]);
  });

  it("values a replay drained while the whole store is more than a day behind the wall clock (a frozen or resyncing node) at its own time's rate", async () => {
    // The live tail sits at the node's head and every row with it, while the
    // lag gates stay open and the replayer drains on (09-15..09-22, 09-25..09-30).
    for (const [headAgo, rangeBehindHead] of [
      [2 * 86_400, 8 * 86_400], // frozen two days; the range ten days back
      [3 * 86_400, 3_600], // resyncing three days behind; the range an hour behind the head
    ]) {
      const head = NOW - headAgo;
      const start = head - rangeBehindHead;
      const window = WINDOW.map((e) => ({ ...e, ts: e.ts - T0 + start }));
      const pools = [
        { ...REF_TODAY, lastTs: head },
        { ...TW_TODAY, lastTs: head },
        { ...QUIET_BEFORE, lastTs: start - 100 },
        { ...XU_TODAY, lastTs: head },
      ];
      const { q, prices } = await ingest(window, { pools });
      expect(await prices.nativeUsdReferencePool()).toBeNull(); // the wall clock finds no reference
      expect(q(`SELECT price_usd, amount_usd FROM swaps WHERE pair = '${QUIET}'`)).toEqual([
        { price_usd: 0.001 * WINDOW_RATE, amount_usd: 0.1 * WINDOW_RATE },
      ]);
      expect(q(`SELECT amount_native, amount_usd FROM swaps WHERE pair = '${XU}'`)).toEqual([
        { amount_native: 250 / WINDOW_RATE, amount_usd: 250 },
      ]);
      // The reference trades themselves, each at its own moment's rate.
      const ref = q(`SELECT amount_usd FROM swaps WHERE pair = '${REF}' ORDER BY block`).map((r) => r.amount_usd as number);
      expect(ref).toHaveLength(3);
      expect(ref[0]).toBeCloseTo(2_400, 6);
      expect(ref[2]).toBeCloseTo(WINDOW_RATE, 6);
    }
  });

  it("values the first swaps of a range drained before the older range below it from the reference trades stored so far", async () => {
    // The replayer drains the newest range first. Range B starts 50 s after
    // range A, which is still owed: B's swap before B's own first reference
    // trade finds none and keeps no USD, and the next one a sample without
    // A's trades. Once A drains, the rate over the final store counts them.
    const s = await setup();
    const rangeA = [0, 10, 20, 30, 40].map((d, i) => refTrade(100 + i, T0 + d, BigInt(2_400 + d)));
    const rangeB = [buyTok(QUIET, 200, T0 + 51), refTrade(201, T0 + 60, 2_600n), buyTok(QUIET, 202, T0 + 61)];
    for (const range of [rangeB, rangeA]) {
      for (const e of range) await s.indexer.handleEvent(e);
      await s.indexer.flush();
    }
    const stored = s.q(`SELECT block, amount_usd FROM swaps WHERE pair = '${QUIET}' ORDER BY block`);
    expect(stored.map((r) => r.block)).toEqual([200, 202]);
    expect(stored[0].amount_usd).toBeNull();
    expect(stored[1].amount_usd).toBeCloseTo(0.1 * 2_600, 6);
    expect(await s.storedRate(T0 + 51)).toBeCloseTo(2_420, 6);
    expect(await s.storedRate(T0 + 61)).toBeCloseTo(2_430, 6);
  });

  it("values a replayed window at its own time's rate though a shallower trusted WETH/USDG pool, quiet since before it, is fresh there", async () => {
    // A thin pool of a trusted factory that stored no trade from before the
    // window until the replay holds the only state fresh at the window's time,
    // while the reference's lies ahead. Its last price is not the rate the
    // window traded at: an hour stale (3,000), pushed to 40,000 by one small
    // swap and left, or a thin v3 pool's spot (the box's 0xfb56…e025, 2,538.51).
    const THIN = "0xa000000000000000000000000000000000000006";
    const sqrtAt = (usdPerWeth: number) => BigInt(Math.round(Math.sqrt((usdPerWeth * 1e6) / 1e18) * 2 ** 96)).toString();
    const cases: Array<[start: number, thin: Pair]> = [
      [T0, pool(THIN, WETH, USDG, E18 / 2n, 1_500n * E6, T0 - 3_600)],
      [T0, pool(THIN, WETH, USDG, (6n * E18) / 100n, 2_400n * E6, T0 - 3_600)],
      // A recent skip the replayer drains an hour late, the pool quiet since ten minutes before it.
      [NOW - 3_600, { ...pool(THIN, WETH, USDG, 571n * 10n ** 15n, 11_150_000n, NOW - 4_200), version: "v3", sqrtPriceX96: sqrtAt(2_538.51) }],
    ];
    for (const [start, thin] of cases) {
      const window = WINDOW.map((e) => ({ ...e, ts: e.ts - T0 + start }));
      const pools = [REF_TODAY, TW_TODAY, { ...QUIET_BEFORE, lastTs: start - 100 }, XU_TODAY, thin];
      const { q, pnl, storedRate } = await ingest(window, { pools });
      expect(await storedRate(start + 12)).toBeCloseTo(WINDOW_RATE, 9);
      expect(q(`SELECT price_usd, amount_usd FROM swaps WHERE pair = '${QUIET}'`)).toEqual([
        { price_usd: 0.001 * WINDOW_RATE, amount_usd: 0.1 * WINDOW_RATE },
      ]);
      expect(q(`SELECT amount_native, amount_usd FROM swaps WHERE pair = '${XU}'`)).toEqual([
        { amount_native: 250 / WINDOW_RATE, amount_usd: 250 },
      ]);
      // The reference trades themselves, each at its own moment's rate.
      const ref = q(`SELECT amount_usd FROM swaps WHERE pair = '${REF}' ORDER BY block`).map((r) => r.amount_usd as number);
      expect(ref[0]).toBeCloseTo(2_400, 6);
      expect(ref[2]).toBeCloseTo(WINDOW_RATE, 6);
      expect(pnl().get(`${TRADER_C}|${TOK}`)).toMatchObject({ bought_usd: 0.1 * WINDOW_RATE, priced_trade_count: 1 });
    }
  });

  it("gives a WETH pool that has traded since its USD at the rate but no USD price: its row is today's", async () => {
    const { q, pnl } = await ingest(WINDOW);
    expect(q(`SELECT price, price_usd, amount_usd FROM swaps WHERE pair = '${TW}'`)).toEqual([
      { price: 0.001, price_usd: null, amount_usd: 0.1 * WINDOW_RATE },
    ]);
    expect(q(`SELECT COUNT(*) AS n FROM candles WHERE pair = '${TW}'`)).toEqual([{ n: 0 }]);
    expect(pnl().get(`${TRADER_A}|${TOK}`)).toMatchObject({ trade_count: 1, priced_trade_count: 0 });
  });

  it("gives a replayed USDG-pool trade its native amount at the window's rate, and keeps its USD from the leg", async () => {
    const { q } = await ingest(WINDOW);
    expect(q(`SELECT price, price_usd, amount_native, amount_usd FROM swaps WHERE pair = '${XU}'`)).toEqual([
      { price: 2.5, price_usd: null, amount_native: 250 / WINDOW_RATE, amount_usd: 250 },
    ]);
    expect(q(`SELECT volume_usd, volume_native FROM pair_hourly WHERE pair = '${XU}'`)).toEqual([
      { volume_usd: 250, volume_native: 250 / WINDOW_RATE },
    ]);
  });

  it("is b1 exactly without a rate source: no USD on WETH pools, no native amount on USDG pools", async () => {
    const { q, reads } = await ingest(WINDOW, { historical: false });
    expect(q("SELECT block, price_usd, amount_native, amount_usd FROM swaps ORDER BY block")).toEqual([
      { block: 100, price_usd: null, amount_native: 1, amount_usd: null },
      { block: 105, price_usd: null, amount_native: 1, amount_usd: null },
      { block: 110, price_usd: null, amount_native: 1, amount_usd: null },
      { block: 112, price_usd: null, amount_native: 0.1, amount_usd: null },
      { block: 113, price_usd: null, amount_native: 0.1, amount_usd: null },
      { block: 114, price_usd: null, amount_native: null, amount_usd: 250 },
    ]);
    expect(reads.ratesAt).toBe(0);
  });

  it("reads the rates once per flush, not once per swap", async () => {
    const many = [...WINDOW, ...Array.from({ length: 50 }, (_, i) => buyTok(QUIET, 200 + i, T0 + 15 + i, TRADER_C))];
    const { reads, q } = await ingest(many);
    expect(reads).toMatchObject({ ratesAt: 1, priceTrail: 1 });
    expect(q(`SELECT COUNT(*) AS n FROM swaps WHERE pair = '${QUIET}' AND amount_usd IS NOT NULL`)).toEqual([{ n: 51 }]);
  });

  it("reads two stretches more than 900 s apart separately, each over its own span", async () => {
    const later = T0 + 6 * 3_600;
    const { reads, q } = await ingest([
      ...WINDOW,
      refTrade(5_000, later, 2_600n),
      buyTok(QUIET, 5_001, later + 1, TRADER_C, 1),
    ]);
    expect(reads.ratesAt).toBe(2);
    expect(reads.spans.map((span) => [Math.min(...span), Math.max(...span)])).toEqual([
      [T0, T0 + 14],
      [later, later + 1],
    ]);
    expect(q("SELECT amount_usd FROM swaps WHERE block = 5001")).toEqual([{ amount_usd: 0.1 * 2_600 }]);
  });

  it("counts a reference trade the store already holds once, as a replay over ingested blocks meets it", async () => {
    // The window's first part was ingested already (a skip-ahead recorded a
    // little early); the replay brings those trades again with the rest.
    const s = await setup();
    const head = [refTrade(100, T0, 2_400n), refTrade(105, T0 + 5, 2_410n), refTrade(110, T0 + 10, 2_420n), refTrade(111, T0 + 11, 2_500n)];
    for (const e of head) await s.indexer.handleEvent(e);
    await s.indexer.flush();
    for (const e of [...head, buyTok(QUIET, 112, T0 + 12)]) await s.indexer.handleEvent(e);
    await s.indexer.flush();
    // Once each, the median of four is the mean of the middle two prices; twice, it would be 2,420.
    const rate = 2 / (1 / 2_410 + 1 / 2_420);
    expect(s.q(`SELECT amount_usd FROM swaps WHERE pair = '${QUIET}'`)).toEqual([{ amount_usd: 0.1 * rate }]);
    expect(await s.storedRate(T0 + 12)).toBe(rate);
  });

  it("is wired by createFeatureIndexers: the SwapIndexer it builds values a replay from the rate source it is given", async () => {
    const { q, reads } = await ingest(WINDOW, { viaFactory: true });
    expect(reads.ratesAt).toBe(1);
    expect(q(`SELECT amount_usd FROM swaps WHERE pair = '${QUIET}'`)).toEqual([{ amount_usd: 0.1 * WINDOW_RATE }]);
  });

  it("fails the flush when the rate read fails, keeps the batch, and values it on the retry", async () => {
    const s = await setup({ failReads: 1 });
    for (const e of WINDOW) await s.indexer.handleEvent(e);
    await expect(s.indexer.flush()).rejects.toThrow("statement timeout");
    expect(s.q("SELECT COUNT(*) AS n FROM swaps")).toEqual([{ n: 0 }]);
    await s.indexer.flush();
    expect(s.q(`SELECT amount_usd FROM swaps WHERE pair = '${QUIET}'`)).toEqual([{ amount_usd: 0.1 * WINDOW_RATE }]);
    expect(s.q(`SELECT trade_count FROM trader_pnl WHERE trader = '${TRADER_C}'`)).toEqual([{ trade_count: 1 }]);
  });
});

describe("SwapIndexer flush keeps the live tail and catch-ups as b1 values them (b1')", () => {
  /** The rows two indexers store for `events`, one with the rate source and one without. */
  async function both(events: readonly DecodedEvent[], pools: readonly Pair[]) {
    const withSource = await ingest(events, { pools });
    const without = await ingest(events, { pools, historical: false });
    const select = "SELECT * FROM swaps ORDER BY block, log_index";
    return { withSource, rows: withSource.q(select), b1: without.q(select) };
  }

  it("stores the live tail's swaps byte for byte as b1 does, with no historical read", async () => {
    const live = [refTrade(100, NOW - 30, 2_490n), buyTok(TW, 101, NOW - 29), buyX(102, NOW - 28)];
    const { withSource, rows, b1 } = await both(live, POOLS);
    expect(rows).toEqual(b1);
    expect(withSource.reads.ratesAt).toBe(0);
    expect(rows.find((r) => r.pair === TW)?.amount_usd).toBe(0.1 * 2_500);
  });

  it("stores a catch-up three days behind byte for byte as b1 does, with no historical read", async () => {
    const t = NOW - 3 * 86_400;
    const pools = [{ ...REF_TODAY, lastBlock: 99, lastTs: t - 10 }, { ...TW_TODAY, lastBlock: 99, lastTs: t - 10 }, XU_TODAY];
    const catchUp = [buyTok(TW, 100, t), refTrade(101, t + 1, 2_420n), buyTok(TW, 102, t + 2, TRADER_A), buyX(103, t + 3)];
    const { withSource, rows, b1 } = await both(catchUp, pools);
    expect(rows).toEqual(b1);
    expect(withSource.reads.ratesAt).toBe(0);
    expect(rows.find((r) => r.block === 100)?.amount_usd).toBe(0.1 * 2_500);
  });

  it("values a flush holding live and replayed swaps each at its own rate", async () => {
    const live = [buyTok(TW, 1_000_100, NOW - 30, TRADER_A)];
    const s = await setup();
    for (const e of [...live, ...WINDOW]) await s.indexer.handleEvent(e);
    await s.indexer.flush();
    expect(s.q("SELECT block, amount_usd FROM swaps WHERE block IN (112, 1000100) ORDER BY block")).toEqual([
      { block: 112, amount_usd: 0.1 * WINDOW_RATE },
      { block: 1_000_100, amount_usd: 0.1 * 2_500 },
    ]);
    // The read covers the replayed stretch only.
    expect(s.reads.spans).toEqual([[T0, T0 + 5, T0 + 10, T0 + 12, T0 + 13, T0 + 14]]);
  });
});

describe("SwapIndexer flush of a gap replay over v3 and v4 WETH pools (b1')", () => {
  const Q96 = 1n << 96n;
  /** sqrtPriceX96 at `wethPerTok` WETH per TOK (both 18 decimals; TOK is token0). */
  const sqrtAt = (wethPerTok: number) => BigInt(Math.floor(Math.sqrt(wethPerTok) * 2 ** 96));
  const SQRT = sqrtAt(0.001);
  /** Active liquidity with 1 WETH of virtual reserve at 0.001 WETH per TOK (1,000 TOK). */
  const L = (E18 * Q96) / SQRT;

  it("checks a replayed v3 swap against the state it reports, not the head's balances, and prices it", async () => {
    const TW3 = "0xa000000000000000000000000000000000000009";
    // The row holds today's balances: TOK fell 100x since, to 0.00001 WETH.
    const today: Pair = { ...pool(TW3, TOK, WETH, 100_000n * E18, 1n * E18, NOW - 60), version: "v3", sqrtPriceX96: sqrtAt(0.00001).toString() };
    const v3Buy: DecodedEvent = {
      abi: "UniswapV3Pool",
      event: "Swap",
      contract: TW3,
      block: 112,
      ts: T0 + 12,
      txHash: `0x${"70".repeat(32)}`,
      logIndex: 0,
      args: { sender: TRADER_C, recipient: TRADER_C, amount0: -100n * E18, amount1: E18 / 10n, sqrtPriceX96: SQRT, liquidity: L, tick: 0n },
    } as unknown as DecodedEvent;
    const pools = [REF_TODAY, today];
    const { q, pnl } = await ingest([...WINDOW.slice(0, 3), v3Buy], { pools });
    expect(q(`SELECT price, price_usd, amount_usd FROM swaps WHERE pair = '${TW3}'`)).toEqual([
      { price: 0.001, price_usd: 0.001 * WINDOW_RATE, amount_usd: 0.1 * WINDOW_RATE },
    ]);
    expect(pnl().get(`${TRADER_C}|${TOK}`)).toMatchObject({ priced_trade_count: 1 });
    // The live tail keeps the row's check: the same print today, 100x off that pool, is dropped.
    const live = await ingest([{ ...v3Buy, block: 1_000_100, ts: NOW - 30 }], { pools });
    expect(live.q(`SELECT price, price_usd, amount_usd FROM swaps WHERE pair = '${TW3}'`)).toEqual([
      { price: null, price_usd: null, amount_usd: 0.1 * 2_500 },
    ]);
  });

  it("prices a replayed v4 swap against the state it reports, though the stored row is today's", async () => {
    const MANAGER = "0x8366a39cc670b4001a1121b8f6a443a643e40951";
    const POOL_ID = `0x${"cd".repeat(32)}`;
    const TW4 = v4SyntheticAddress(POOL_ID);
    const today: Pair = {
      ...pool(TW4, TOK, WETH, 100_000n * E18, 1n * E18, NOW - 60),
      factory: "0x0000000000000000000000000000000000000000",
      version: "v4",
      sqrtPriceX96: sqrtAt(0.00001).toString(),
      poolId: POOL_ID,
    };
    // The swapper's deltas: 100 TOK received, 0.1 WETH paid in.
    const v4Buy: DecodedEvent = {
      abi: "UniswapV4PoolManager",
      event: "Swap",
      contract: MANAGER,
      block: 112,
      ts: T0 + 12,
      txHash: `0x${"74".repeat(32)}`,
      logIndex: 0,
      args: { id: POOL_ID, sender: TRADER_C, amount0: 100n * E18, amount1: -(E18 / 10n), sqrtPriceX96: SQRT, liquidity: L, tick: 0n, fee: 3000 },
    } as unknown as DecodedEvent;
    const { q, pnl } = await ingest([...WINDOW.slice(0, 3), v4Buy], { pools: [REF_TODAY, today], v4Managers: [MANAGER] });
    expect(q(`SELECT price, price_usd, amount_usd FROM swaps WHERE pair = '${TW4}'`)).toEqual([
      { price: 0.001, price_usd: 0.001 * WINDOW_RATE, amount_usd: 0.1 * WINDOW_RATE },
    ]);
    expect(pnl().get(`${TRADER_C}|${TOK}`)).toMatchObject({ priced_trade_count: 1 });
  });
});

describe("A skip from the last day drained more than 15 minutes late, in the 24h figures (b1')", () => {
  /** The default listing rules (config/env.ts), with USDG listed as well: stable bases hidden, a $50 floor per pool. */
  const DEX: DexConfig = {
    factories: [],
    v3Factories: [],
    trustedFactories: [FACTORY],
    poolProvenance: "observe",
    v3RefreshIntervalMs: 0,
    v3RefreshMaxPools: 0,
    v4PoolManagers: [],
    v4Disabled: false,
    v4InitPrepassEnabled: false,
    wrappedNative: WETH,
    stablecoins: [],
    minLiquidityNative: 0,
    minMarketCapLiquidityUsd: 0,
    maxMarketCapUsd: 1e15,
    listedQuotes: [WETH, USDG],
    excludeStableBases: true,
    minListingLiquidityUsd: 50,
  };
  const LAUNCH: LaunchConfig = { factories: [], launchpadUrl: "", graduationTargetNative: 0, lookbackBlocks: 0, synthDisabled: false };
  /** `events`, laid out from T0, moved to a stretch the live tail skipped at `start`. */
  const skippedAt = (start: number, events: readonly DecodedEvent[]) => events.map((e) => ({ ...e, ts: e.ts - T0 + start }));

  /** The store `events` leave, with the API over it and the screener rebuilt from it. */
  async function served(events: readonly DecodedEvent[], opts: Parameters<typeof setup>[0]) {
    const s = await ingest(events, opts);
    const api = new AnalyticsService(s.env.repos, s.prices, DEX, LAUNCH);
    await new TokenListingService(s.env.repos, s.prices, DEX).refresh();
    const screener = (await s.env.repos.tokenListings.list(10, "volume")).map(({ updatedAt: _, ...row }) => row);
    return { s, api, screener };
  }

  it("adds its USD at its own time's rate to a WETH pool's 1h, 6h and 24h volume and its native volume to a USDG pool's, and leaves the screener's volume as b1 left it", async () => {
    // The live tail skipped these blocks half an hour ago, and the replayer
    // drains them now: the reference's stored state lies more than 900 s
    // after them, so they wait for their own time's rate, 2,410.
    const start = NOW - 1_800;
    const pools = [REF_TODAY, TW_TODAY, { ...QUIET_BEFORE, lastTs: start - 100 }, XU_TODAY];
    const figures = async (historical: boolean) => {
      const { api, screener } = await served(skippedAt(start, WINDOW), { pools, historical });
      return {
        weth: (await api.pairStats(QUIET))!.windows,
        wethDto: await api.pair(TW),
        usdg: (await api.pairStats(XU))!.windows,
        usdgDto: (await api.pair(XU))!,
        screener,
      };
    };
    const now = await figures(true);
    const b1 = await figures(false); // b1 as deployed: the indexer without a rate source
    // The WETH pool's pair page gains the trade's USD, where b1 adds none.
    // Its 1h window reads the swaps; 6h is pair_hourly's 24h figure x 6/24.
    const usd = 0.1 * WINDOW_RATE;
    const wethUsd = (w: typeof now.weth) => [w.h1.volumeUsd, w.h1.buyVolumeUsd, w.h6.volumeUsd, w.h24.volumeUsd];
    expect(wethUsd(now.weth)).toEqual([usd, usd, usd * (6 / 24), usd]);
    expect(wethUsd(b1.weth)).toEqual([0, 0, 0, 0]);
    // The USDG pool gains its native volume at that rate, and with it the
    // pair's 24h volume, which values native volume at the live 2,500.
    const native = 250 / WINDOW_RATE;
    expect([now.usdg.h1.volumeNative, now.usdg.h24.volumeNative, now.usdgDto.volume24hNative]).toEqual([native, native, native]);
    expect(now.usdgDto.volume24hUsd).toBeCloseTo(native * 2_500, 9);
    expect([b1.usdg.h1.volumeNative, b1.usdg.h24.volumeNative, b1.usdgDto.volume24hNative, b1.usdgDto.volume24hUsd]).toEqual([0, 0, 0, 0]);
    expect([now.usdg.h24.volumeUsd, b1.usdg.h24.volumeUsd]).toEqual([250, 250]);
    // Unchanged: a WETH pool's native volume, which its pair DTO values at
    // the live rate, and the screener, which counts only pools with WETH
    // liquidity (not the USDG pool) at their native volume.
    expect([now.weth.h24.volumeNative, b1.weth.h24.volumeNative]).toEqual([0.1, 0.1]);
    expect(now.wethDto).toEqual(b1.wethDto);
    expect(now.screener).toEqual(b1.screener);
    expect(now.screener).toMatchObject([{ address: TOK, volume24hNative: 0.2, volume24hUsd: 500, txns24h: 2 }]);
  });

  it("sets a v3 WETH pool's 24h price change from the skip's prices, checked against the states its swaps report, on the pair page and the screener", async () => {
    // The skip holds the pool's only trades of the day, at 0.001 and then
    // 0.0011 WETH per TOK, and the row's balances are 100x off both. b1
    // checked a replayed v3 WETH swap against the row, as the live tail
    // checks its own: both prices are dropped and there is no 24h change.
    // Checked against the states the swaps report, both stand: +10% on the
    // pair page, on the pair DTO, and on the screener row of the token whose
    // primary pool this is, the row a 24h-move alert reads.
    const Q96 = 1n << 96n;
    const sqrtAt = (wethPerTok: number) => BigInt(Math.floor(Math.sqrt(wethPerTok) * 2 ** 96));
    const TW3 = "0xa000000000000000000000000000000000000009";
    const row: Pair = { ...pool(TW3, TOK, WETH, 100_000n * E18, 1n * E18, NOW - 60), version: "v3", sqrtPriceX96: sqrtAt(0.00001).toString() };
    /** 100 TOK bought for `weth` raw WETH, leaving the pool at `wethPerTok` with 1 WETH of virtual reserve. */
    const v3Buy = (block: number, ts: number, wethPerTok: number, weth: bigint): DecodedEvent => {
      const sqrtPriceX96 = sqrtAt(wethPerTok);
      return {
        abi: "UniswapV3Pool",
        event: "Swap",
        contract: TW3,
        block,
        ts,
        txHash: `0x${block.toString(16).padStart(64, "0")}`,
        logIndex: 0,
        args: { sender: TRADER_C, recipient: TRADER_C, amount0: -100n * E18, amount1: weth, sqrtPriceX96, liquidity: (E18 * Q96) / sqrtPriceX96, tick: 0n },
      } as unknown as DecodedEvent;
    };
    const day = async (start: number) => {
      const trades = [...WINDOW.slice(0, 3), v3Buy(112, T0 + 12, 0.001, E18 / 10n), v3Buy(113, T0 + 13, 0.0011, (11n * E18) / 100n)];
      const { s, api, screener } = await served(skippedAt(start, trades), { pools: [REF_TODAY, row] });
      return {
        prices: s.q(`SELECT price FROM swaps WHERE pair = '${TW3}' ORDER BY block`).map((r) => r.price),
        page: (await api.pairStats(TW3))!.windows.h24.priceChange,
        dto: (await api.pair(TW3))!.priceChange24h,
        screener: screener.map((r) => [r.address, r.primaryPool, r.priceChange24h]),
      };
    };
    const change = (0.0011 - 0.001) / 0.001;
    expect(await day(NOW - 1_800)).toEqual({ prices: [0.001, 0.0011], page: change, dto: change, screener: [[TOK, TW3, change]] });
    // The same prints on the live tail, checked against the row as b1 checked a replay's.
    expect(await day(NOW - 42)).toEqual({ prices: [null, null], page: null, dto: null, screener: [[TOK, TW3, null]] });
  });
});
