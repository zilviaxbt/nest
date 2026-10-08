import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

import { HistoricalNativeUsd, KNOWN_STABLECOIN_ADDRESSES, PriceService } from "../../pricing";
import { CandleRollupService } from "../../services/CandleRollupService";
import { ClampPnlRollupService } from "../../services/ClampPnlRollupService";
import { PairService } from "../../services/PairService";
import { TraderRollupService } from "../../services/TraderRollupService";
import { VolumeRollupService } from "../../services/VolumeRollupService";
import { NoopLogger, makeEnv } from "../../test/kit";
import type { DecodedEvent, Pair } from "../../types";
import { v4SyntheticAddress } from "../v4/v4Identity";
import { SwapIndexer } from "./SwapIndexer";

/**
 * Pools quoted in a stablecoin known by address, end to end (pricing design
 * section 7, "SwapIndexer flush"): the real PriceService values each swap over
 * an in-memory SQLite store and the real rollups fold the flush. The batch is
 * a catch-up three days behind the wall clock, so every USD figure here also
 * depends on the reference being judged at the trade's block time (b1). The
 * review cases at the end cover a v2 round trip of the stable, the dust check
 * on v4 and v3 pools (live and in a gap replay), a gap replay over a v2 pool,
 * and the windows after a skip-ahead past a day.
 */

const WETH = "0x0bd7d308f8e1639fab988df18a8011f41eacad73";
const USDG = KNOWN_STABLECOIN_ADDRESSES[0];
const X = "0x1234000000000000000000000000000000000000"; // below USDG: X/USDG has USDG as token1
const Y = "0x7abc000000000000000000000000000000000000"; // above USDG: USDG/Y has USDG as token0
const TOK = "0x0abc000000000000000000000000000000000000"; // a WETH-quoted token, for contrast
const FACTORY = "0xfac0000000000000000000000000000000000000";
const REF = "0xa000000000000000000000000000000000000001"; // WETH/USDG: the native/USD reference
const XU = "0xa000000000000000000000000000000000000002"; // X/USDG
const UY = "0xa000000000000000000000000000000000000003"; // USDG/Y
const TW = "0xa000000000000000000000000000000000000004"; // TOK/WETH
const TRADER_A = `0x${"a1".repeat(20)}`;
const TRADER_B = `0x${"b2".repeat(20)}`;
const TRADER_C = `0x${"c3".repeat(20)}`;
const E18 = 10n ** 18n;
const E6 = 10n ** 6n;
/** The batch's chain time: three days behind the wall clock, on an hour boundary so every bucket is shared. */
const T = Math.floor(Date.now() / 3_600_000) * 3_600 - 3 * 86_400;

function pool(address: string, token0: string, token1: string, reserve0: bigint, reserve1: bigint): Pair {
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
    lastBlock: 99,
    // The reference's last stored trade, 10 s before the batch.
    lastTs: T - 10,
  };
}

const POOLS: Pair[] = [
  pool(REF, WETH, USDG, 10n * E18, 25_000n * E6), // 2,500 USD per WETH
  pool(XU, X, USDG, 10_000n * E18, 25_000n * E6), // 2.5 USDG per X
  pool(UY, USDG, Y, 25_000n * E6, 5_000n * E18), // 0.2 Y per USDG
  pool(TW, TOK, WETH, 1_000n * E18, 1n * E18), // 0.001 WETH per TOK
];

/** A V2 Swap log at `block`, one block per second from T. */
function v2Swap(
  contract: string,
  block: number,
  trader: string,
  legs: { amount0In: bigint; amount1In: bigint; amount0Out: bigint; amount1Out: bigint },
): DecodedEvent {
  return {
    abi: "UniswapV2Pair",
    event: "Swap",
    contract,
    block,
    ts: T + (block - 100),
    txHash: `0x${block.toString(16).padStart(64, "0")}`,
    logIndex: 0,
    args: { ...legs, sender: trader, to: trader },
  } as unknown as DecodedEvent;
}

const EVENTS: DecodedEvent[] = [
  // A buys 100 X for 250 USDG, then sells 40 X for 120 USDG.
  v2Swap(XU, 100, TRADER_A, { amount0In: 0n, amount1In: 250n * E6, amount0Out: 100n * E18, amount1Out: 0n }),
  v2Swap(XU, 101, TRADER_A, { amount0In: 40n * E18, amount1In: 0n, amount0Out: 0n, amount1Out: 120n * E6 }),
  // B pays 100 USDG for 20 Y on the pool whose base is USDG.
  v2Swap(UY, 102, TRADER_B, { amount0In: 100n * E6, amount1In: 0n, amount0Out: 0n, amount1Out: 20n * E18 }),
  // C buys 100 TOK for 0.1 WETH: the WETH path, valued at the same trade-time rate.
  v2Swap(TW, 103, TRADER_C, { amount0In: 0n, amount1In: E18 / 10n, amount0Out: 100n * E18, amount1Out: 0n }),
];

/**
 * A fresh store holding the tokens and `pools`, with the real PairService,
 * PriceService and rollups over it. `v4Managers` admits v4 swaps from those
 * PoolManagers (none by default, as for the v2 batch). `contracts` answers the
 * pool reads for a pool the batch discovers (by default none is read).
 */
async function setup(pools: readonly Pair[] = POOLS, v4Managers: string[] = [], contracts: unknown = {}) {
  const env = makeEnv();
  for (const [address, symbol, decimals] of [
    [WETH, "WETH", 18],
    [USDG, "USDG", 6],
    [X, "XXX", 18],
    [Y, "YYY", 18],
    [TOK, "TOK", 18],
  ] as const) {
    await env.repos.tokens.upsert({ address, symbol, name: symbol, decimals, totalSupply: "0", firstSeenBlock: 1 });
  }
  for (const p of pools) await env.repos.pairs.upsert(p);

  const prices = new PriceService(env.repos.pairs, env.repos.tokens, {
    wrappedNative: WETH,
    stablecoins: [],
    trustedFactories: [FACTORY],
    minLiquidityNative: 0,
  } as never);
  // Unless `contracts` says otherwise, every pool here is stored, so resolving
  // one never reaches the chain.
  const pairService = new PairService(
    env.repos.pairs,
    { ensure: async () => undefined } as never,
    contracts as never,
    new NoopLogger(),
    { trustedFactories: [FACTORY], mode: "observe" },
  );
  const indexer = new SwapIndexer(
    pairService,
    prices,
    env.repos,
    new CandleRollupService(env.repos.candles),
    new VolumeRollupService(env.repos.pairHourly),
    new TraderRollupService(env.repos.traderStats, env.repos.pairs, WETH),
    undefined,
    new NoopLogger(),
    WETH,
    v4Managers,
    new ClampPnlRollupService(),
  );

  const q = (sql: string) => env.db.db.prepare(sql).all() as Array<Record<string, unknown>>;
  /** trader_pnl rows, keyed the way both the seed and the rollup key them. */
  const pnl = () =>
    (env.db.db.prepare("SELECT * FROM trader_pnl").all() as Array<Record<string, unknown> & { trader: string; token: string }>).map(
      (r) => [`${r.trader}|${r.token}`, r] as const,
    );
  return { env, prices, pairService, indexer, q, pnl };
}

/** `events` handled and flushed as one batch over the default pools. */
async function ingest(events: readonly DecodedEvent[] = EVENTS) {
  const s = await setup();
  for (const e of events) await s.indexer.handleEvent(e);
  await s.indexer.flush();
  return s;
}

/**
 * The trader seed's own accounting (scripts/seed-trader-pnl.mjs), run over the
 * archive rows this flush wrote: its pool→token rule (its `const base = …`
 * line) and its apply(), in the chain order its walk reads them. Only the
 * accounting is executed; the script's database code is never loaded.
 */
function seedAccumulate(archive: Array<Record<string, unknown>>): Map<string, Record<string, number>> {
  const script = readFileSync(resolve(__dirname, "../../../scripts/seed-trader-pnl.mjs"), "utf8");
  const rule = /const base = ([^;]+);/.exec(script)?.[1];
  const from = script.indexOf("function apply(row)");
  const to = script.indexOf("/** Walk chronologically");
  if (!rule || from < 0 || to < from) throw new Error("seed-trader-pnl.mjs no longer has the shape this test reads");

  const poolToken = new Map(
    POOLS.map((p) => [p.address, runInNewContext(rule, { t0: p.token0, t1: p.token1, WNATIVE: WETH }) as string]),
  );
  const acc = new Map<string, Record<string, number>>();
  const apply = runInNewContext(`${script.slice(from, to)}; apply`, {
    acc,
    poolToken,
    dirty: null,
    unmappedPools: 0,
  }) as (row: Record<string, unknown>) => void;
  for (const row of archive) apply(row);
  return acc;
}

describe("SwapIndexer flush over pools quoted in a stablecoin known by address", () => {
  it("stores each swap's USD from its stable leg, and priceUsd only where the stable is token1", async () => {
    const { q } = await ingest();
    const rows = q("SELECT pair, price, price_usd, amount_native, amount_usd FROM swaps ORDER BY block");
    expect(rows).toHaveLength(4);
    const [buy, sell, onUy, onTw] = rows;
    expect(buy).toMatchObject({ pair: XU, price: 2.5, price_usd: 2.5, amount_usd: 250 });
    expect(buy.amount_native).toBeCloseTo(0.1, 12);
    expect(sell).toMatchObject({ pair: XU, price: 3, price_usd: 3, amount_usd: 120 });
    expect(sell.amount_native).toBeCloseTo(0.048, 12);
    // USDG is that pool's base: honest USD, no USD price until the orientation rule changes.
    expect(onUy).toMatchObject({ pair: UY, price: 0.2, price_usd: null, amount_usd: 100 });
    expect(onUy.amount_native).toBeCloseTo(0.04, 12);
    // A WETH pool three days behind the wall clock still gets its USD (b1).
    expect(onTw.price_usd).toBeCloseTo(2.5, 9);
    expect(onTw.amount_usd).toBeCloseTo(250, 9);
  });

  it("gives the token1 pool candles and the token0 pool none", async () => {
    const { q } = await ingest();
    expect(q("SELECT DISTINCT pair FROM candles ORDER BY pair").map((r) => r.pair)).toEqual([XU, TW]);
    const minute = q(`SELECT open, high, low, close, volume FROM candles WHERE pair = '${XU}' AND interval_sec = 60`);
    expect(minute).toEqual([{ open: 2.5, high: 3, low: 2.5, close: 3, volume: 370 }]);
  });

  it("rolls the honest legs into hourly volume and the per-pair trader stats", async () => {
    const { q } = await ingest();
    const hourly = q("SELECT pair, volume_usd, volume_native FROM pair_hourly ORDER BY pair");
    const byPair = new Map(hourly.map((r) => [r.pair, r]));
    expect(byPair.get(XU)?.volume_usd).toBeCloseTo(370, 9);
    expect(byPair.get(XU)?.volume_native).toBeCloseTo(0.148, 12);
    expect(byPair.get(UY)?.volume_usd).toBeCloseTo(100, 9);
    const stats = q(`SELECT trader, buy_volume_usd, sell_volume_usd FROM pair_trader_stats WHERE pair = '${XU}'`);
    expect(stats).toEqual([{ trader: TRADER_A, buy_volume_usd: 250, sell_volume_usd: 120 }]);
  });

  it("scores the token1 pool's trades in trader_pnl and leaves the token0 pool's unpriced", async () => {
    const pnl = new Map((await ingest()).pnl());
    expect(pnl.get(`${TRADER_A}|${X}`)).toMatchObject({
      bought_qty: 100,
      bought_usd: 250,
      sold_qty: 40,
      sold_usd: 120,
      position_qty: 60,
      realized_pnl: 20, // 40 X sold for 120 against a 2.5 basis
      trade_count: 2,
      priced_trade_count: 2,
    });
    // USDG/Y keys on its base, USDG, and has no price to derive a quantity from.
    expect(pnl.get(`${TRADER_B}|${USDG}`)).toMatchObject({ trade_count: 1, priced_trade_count: 0 });
  });

  it("keeps seed/live parity: the seed's own accounting over the archive equals the live trader_pnl", async () => {
    const { q, pnl } = await ingest();
    const archive = q(
      "SELECT trader, pair, side, amount_usd, price_usd, ts, block FROM swap_archive ORDER BY block, log_index",
    );
    const seeded = seedAccumulate(archive);
    const live = pnl();
    expect([...seeded.keys()].sort()).toEqual(live.map(([key]) => key).sort());
    for (const [key, r] of live) {
      const s = seeded.get(key)!;
      expect({
        boughtQty: s.boughtQty,
        boughtUsd: s.boughtUsd,
        soldQty: s.soldQty,
        soldUsd: s.soldUsd,
        positionQty: s.positionQty,
        realizedPnl: s.realizedPnl,
        tradeCount: s.tradeCount,
        pricedTradeCount: s.pricedTradeCount,
        lastBlock: s.lastBlock,
        firstTs: s.firstTs,
        lastTs: s.lastTs,
      }).toEqual({
        boughtQty: r.bought_qty,
        boughtUsd: r.bought_usd,
        soldQty: r.sold_qty,
        soldUsd: r.sold_usd,
        positionQty: r.position_qty,
        realizedPnl: r.realized_pnl,
        tradeCount: r.trade_count,
        pricedTradeCount: r.priced_trade_count,
        lastBlock: r.last_block,
        firstTs: r.first_ts,
        lastTs: r.last_ts,
      });
    }
  });
});

describe("SwapIndexer flush over a v2 round trip of the stable", () => {
  it("scores a sale that borrows and repays USDG through the pair at the USDG it fetched", async () => {
    const { q, pnl } = await ingest([
      // A buys 400 X for 1,000 USDG...
      v2Swap(XU, 100, TRADER_A, { amount0In: 0n, amount1In: 1_000n * E6, amount0Out: 400n * E18, amount1Out: 0n }),
      // ...and sells them back: 24,000 USDG out of the pair, 23,000 paid back in
      // the same call. Summed, that is a $47,000 sale at 117.5, inside the band.
      v2Swap(XU, 101, TRADER_A, { amount0In: 400n * E18, amount1In: 23_000n * E6, amount0Out: 0n, amount1Out: 24_000n * E6 }),
    ]);
    expect(q("SELECT price_usd, amount_usd FROM swaps ORDER BY block")).toEqual([
      { price_usd: 2.5, amount_usd: 1_000 },
      { price_usd: 2.5, amount_usd: 1_000 },
    ]);
    expect(new Map(pnl()).get(`${TRADER_A}|${X}`)).toMatchObject({ sold_usd: 1_000, realized_pnl: 0 });
    expect(q(`SELECT sell_volume_usd FROM pair_trader_stats WHERE pair = '${XU}'`)).toEqual([{ sell_volume_usd: 1_000 }]);
  });
});

describe("SwapIndexer flush over a v4 pool quoted in USDG: the 50x check uses the pool as the swap left it", () => {
  const MANAGER = "0x8366a39cc670b4001a1121b8f6a443a643e40951";
  const POOL_ID = `0x${"ab".repeat(32)}`;
  const XU4 = v4SyntheticAddress(POOL_ID);
  const Q96 = 1n << 96n;
  /** sqrtPriceX96 at `usdgPerX` USDG per X (raw ratio usdgPerX × 1e6 / 1e18). */
  const sqrtAt = (usdgPerX: number) => BigInt(Math.floor(Math.sqrt((usdgPerX * 1e6) / 1e18) * 2 ** 96));
  const SQRT_2_5 = sqrtAt(2.5);
  /** Active liquidity with 25,000 USDG of virtual reserve at 2.5 (10,000 X). */
  const L = (25_000n * E6 * Q96) / SQRT_2_5;

  /** A v4 Swap: `amount0` / `amount1` are the swapper's deltas (negative = paid in). */
  function v4Swap(block: number, amount0: bigint, amount1: bigint, sqrtPriceX96: bigint, liquidity = L): DecodedEvent {
    return {
      abi: "UniswapV4PoolManager",
      event: "Swap",
      contract: MANAGER,
      block,
      ts: T + (block - 100),
      txHash: `0x${block.toString(16).padStart(64, "0")}`,
      logIndex: 0,
      args: { id: POOL_ID, sender: TRADER_A, amount0, amount1, sqrtPriceX96, liquidity, tick: 0n, fee: 3000 },
    } as unknown as DecodedEvent;
  }

  it("rejects a dust print on a pool initialized while the indexer runs", async () => {
    // getKnown caches the Initialize row, reserves 0 / 0, and serves it from then on.
    const { pairService, indexer, q } = await setup([POOLS[0]], [MANAGER]);
    await pairService.createFromV4Initialize({
      poolId: POOL_ID,
      token0: X,
      token1: USDG,
      hooks: "0x0000000000000000000000000000000000000000",
      feeTier: 3000,
      sqrtPriceX96: SQRT_2_5.toString(),
      block: 99,
      ts: T - 1,
      ctx: { txHash: "0x", block: 99, ts: T - 1 },
    });
    await indexer.handleEvent(v4Swap(100, 100n * E18, -250n * E6, SQRT_2_5)); // 100 X for 250 USDG
    await indexer.flush();
    // An exact-output buy of 1 wei of X costs at least 1 raw USDG: $1e12 per X.
    await indexer.handleEvent(v4Swap(101, 1n, -1n, SQRT_2_5));
    await indexer.flush();

    expect(q("SELECT block, price_usd, amount_usd FROM swaps ORDER BY block")).toEqual([
      { block: 100, price_usd: 2.5, amount_usd: 250 },
      { block: 101, price_usd: null, amount_usd: 0.000001 },
    ]);
    expect(q(`SELECT high FROM candles WHERE pair = '${XU4}' AND interval_sec = 60`)).toEqual([{ high: 2.5 }]);
  });

  it("keeps an honest price on a pool that moved 100x since it was first read", async () => {
    // Stored before this process booted, at 2.5 USDG per X.
    const stored: Pair = {
      ...pool(XU4, X, USDG, 10_000n * E18, 25_000n * E6),
      factory: "0x0000000000000000000000000000000000000000",
      version: "v4",
      sqrtPriceX96: SQRT_2_5.toString(),
      poolId: POOL_ID,
    };
    const { indexer, q } = await setup([POOLS[0], stored], [MANAGER]);
    // A buy that takes 9,000 X for 225,000 USDG moves the price to 250
    // (sqrtPrice x10 at the same liquidity), at an average of 25.
    const SQRT_250 = SQRT_2_5 * 10n;
    await indexer.handleEvent(v4Swap(100, 9_000n * E18, -225_000n * E6, SQRT_250));
    await indexer.flush();
    // The next buy pays the new price: 250 USDG for 1 X.
    await indexer.handleEvent(v4Swap(101, 1n * E18, -250n * E6, SQRT_250));
    await indexer.flush();

    expect(q("SELECT block, price_usd FROM swaps ORDER BY block")).toEqual([
      { block: 100, price_usd: 25 },
      { block: 101, price_usd: 250 },
    ]);
  });

  it("checks a gap replay's swap against the state it reports, though the stored row is today's", async () => {
    const now = Math.floor(Date.now() / 1000);
    // Stored a minute ago, after X rose 100x to 250 USDG.
    const today: Pair = {
      ...pool(XU4, X, USDG, 1_000n * E18, 250_000n * E6),
      factory: "0x0000000000000000000000000000000000000000",
      version: "v4",
      sqrtPriceX96: (SQRT_2_5 * 10n).toString(),
      poolId: POOL_ID,
      lastBlock: 1_000_000,
      lastTs: now - 60,
    };
    const { indexer, q } = await setup([{ ...POOLS[0], lastTs: now - 60 }, today], [MANAGER]);
    // Ten days ago, on the pool's 2.5 then: 100 X for 250 USDG.
    await indexer.handleEvent({ ...v4Swap(100, 100n * E18, -250n * E6, SQRT_2_5), ts: now - 10 * 86_400 });
    await indexer.flush();
    expect(q("SELECT price_usd, amount_usd FROM swaps")).toEqual([{ price_usd: 2.5, amount_usd: 250 }]);
    expect(q(`SELECT close FROM candles WHERE pair = '${XU4}' AND interval_sec = 60`)).toEqual([{ close: 2.5 }]);
  });
});

describe("SwapIndexer flush of a gap replay over a v2 pool quoted in USDG", () => {
  const now = Math.floor(Date.now() / 1000);
  /** Ten days ago, when X traded at 2.5 USDG. A gap replay drains that range today. */
  const tradeTs = now - 10 * 86_400;
  /** X/USDG as stored at `lastTs`. */
  const xuStored = (x: bigint, usdg: bigint, lastBlock: number, lastTs: number): Pair => ({
    ...pool(XU, X, USDG, x * E18, usdg * E6),
    lastBlock,
    lastTs,
  });
  const at = (e: DecodedEvent): DecodedEvent => ({ ...e, ts: tradeTs + (e.block - 100) });
  const REPLAYED = [
    // A buys 100 X for 250 USDG, on the pool's 2.5.
    at(v2Swap(XU, 100, TRADER_A, { amount0In: 0n, amount1In: 250n * E6, amount0Out: 100n * E18, amount1Out: 0n })),
    // A dust print: 1 raw USDG for 4e-9 X is 250 USDG per X, 100x the pool's price then.
    at(v2Swap(XU, 101, TRADER_B, { amount0In: 0n, amount1In: 1n, amount0Out: 4_000_000_000n, amount1Out: 0n })),
  ];

  /** The range replayed over a store whose X/USDG row is `xu`, the reference trading a minute ago. */
  async function replay(xu: Pair) {
    const s = await setup([{ ...POOLS[0], lastBlock: 1_000_000, lastTs: now - 60 }, xu]);
    for (const e of REPLAYED) await s.indexer.handleEvent(e);
    await s.indexer.flush();
    return s;
  }

  it("prices a replayed trade only against the pool as the trade met it, whatever the pool did since", async () => {
    // Today's row, after X rose 100x, and after it did not move at all. Judged
    // against it, the first kept the dust print and the second the honest one.
    for (const today of [xuStored(1_000n, 250_000n, 1_000_000, now - 60), xuStored(10_000n, 25_000n, 1_000_000, now - 60)]) {
      const { q, pnl } = await replay(today);
      expect(q("SELECT price_usd, amount_usd FROM swaps ORDER BY block")).toEqual([
        { price_usd: null, amount_usd: 250 },
        { price_usd: null, amount_usd: 0.000001 },
      ]);
      expect(q("SELECT COUNT(*) AS n FROM candles")).toEqual([{ n: 0 }]);
      expect(new Map(pnl()).get(`${TRADER_A}|${X}`)).toMatchObject({ trade_count: 1, priced_trade_count: 0 });
    }
    // A row stored at the trade (the replay itself carried the pool there)
    // still checks it: the honest price is kept and the dust print dropped.
    const { q } = await replay(xuStored(10_000n, 25_000n, 99, tradeTs - 5));
    expect(q("SELECT price_usd FROM swaps ORDER BY block")).toEqual([{ price_usd: 2.5 }, { price_usd: null }]);
  });
});

describe("SwapIndexer flush over a v3 pool quoted in USDG: the 50x check uses the pool as the swap left it", () => {
  const XU3 = "0xa000000000000000000000000000000000000009";
  const Q96 = 1n << 96n;
  /** sqrtPriceX96 at `usdgPerX` USDG per X (raw ratio usdgPerX × 1e6 / 1e18). */
  const sqrtAt = (usdgPerX: number) => BigInt(Math.floor(Math.sqrt((usdgPerX * 1e6) / 1e18) * 2 ** 96));
  /** Active liquidity with 25,000 USDG of virtual reserve at `usdgPerX`. */
  const liquidityAt = (usdgPerX: number) => (25_000n * E6 * Q96) / sqrtAt(usdgPerX);
  const now = Math.floor(Date.now() / 1000);
  /** Ten days ago, when X traded at 2.5 USDG. A gap replay drains that range today. */
  const tradeTs = now - 10 * 86_400;

  /** A v3 Swap at `ts`: `amount0` / `amount1` from the pool's side (positive = paid in), and its post-swap state. */
  function v3Swap(block: number, ts: number, trader: string, amount0: bigint, amount1: bigint, usdgPerX: number): DecodedEvent {
    return {
      abi: "UniswapV3Pool",
      event: "Swap",
      contract: XU3,
      block,
      ts,
      txHash: `0x${block.toString(16).padStart(64, "0")}`,
      logIndex: 0,
      args: {
        sender: trader,
        recipient: trader,
        amount0,
        amount1,
        sqrtPriceX96: sqrtAt(usdgPerX),
        liquidity: liquidityAt(usdgPerX),
        tick: 0n,
      },
    } as unknown as DecodedEvent;
  }

  /** X/USDG as a v3 row: its reserves are the pool's token balances, at its price `usdgPerX`. */
  const xu3 = (x: bigint, usdg: bigint, usdgPerX: number, lastBlock: number, lastTs: number): Pair => ({
    ...pool(XU3, X, USDG, x * E18, usdg * E6),
    version: "v3",
    sqrtPriceX96: sqrtAt(usdgPerX).toString(),
    lastBlock,
    lastTs,
  });

  const REPLAYED = [
    // A buys 100 X for 250 USDG, on the pool's 2.5 then.
    v3Swap(100, tradeTs, TRADER_A, -100n * E18, 250n * E6, 2.5),
    // An exact-output buy of 1e9 wei of X, rounded up to 1 raw USDG: 1,000 USDG per X, 400x the pool then.
    v3Swap(101, tradeTs + 1, TRADER_B, -1_000_000_000n, 1n, 2.5),
  ];

  /**
   * The range replayed over a store holding `stored` and the reference (which
   * traded a minute ago), with the chain head's X/USDG pool being `head`: what
   * the pool's own reads answer when the replay first meets it.
   */
  async function replay(stored: readonly Pair[], head: Pair) {
    const contracts = {
      getPoolState: async () => ({
        version: "v3",
        token0: X,
        token1: USDG,
        factory: FACTORY,
        reserve0: BigInt(head.reserve0),
        reserve1: BigInt(head.reserve1),
        sqrtPriceX96: BigInt(head.sqrtPriceX96 ?? "0"),
        feeTier: 3000,
      }),
      poolRegistration: async () => ({ status: "registered" }),
    };
    const s = await setup([{ ...POOLS[0], lastBlock: 1_000_000, lastTs: now - 60 }, ...stored], [], contracts);
    // LogPoller resolves a window's unknown pools first, at its first block and last time.
    await s.pairService.ensureMany([XU3], 100, tradeTs + 1, 4);
    for (const e of REPLAYED) await s.indexer.handleEvent(e);
    await s.indexer.flush();
    return s;
  }

  it("checks a replayed trade on a pool the replay itself stores against the trade's state, not the head's balances", async () => {
    // Created inside the skipped range and quiet since: the replay stores the
    // pool with the chain head's balances under the window's own time, and no
    // v3 swap rewrites them. After X rose 100x, judged against those, the
    // honest print was dropped and the dust print kept; with X flat, the reverse.
    for (const head of [xu3(1_000n, 250_000n, 250, 0, 0), xu3(10_000n, 25_000n, 2.5, 0, 0)]) {
      const { q } = await replay([], head);
      expect(q(`SELECT reserve1, last_ts FROM pairs WHERE address = '${XU3}'`)).toEqual([
        { reserve1: head.reserve1, last_ts: tradeTs + 1 },
      ]);
      expect(q("SELECT block, price_usd, amount_usd FROM swaps ORDER BY block")).toEqual([
        { block: 100, price_usd: 2.5, amount_usd: 250 },
        { block: 101, price_usd: null, amount_usd: 0.000001 },
      ]);
      expect(q(`SELECT DISTINCT open, high, low, close FROM candles WHERE pair = '${XU3}'`)).toEqual([
        { open: 2.5, high: 2.5, low: 2.5, close: 2.5 },
      ]);
    }
  });

  it("checks a replayed trade on a pool that has traded since against the trade's state too, so it scores", async () => {
    // Stored a minute ago, after X rose 100x: no longer the pool the trade met.
    const today = xu3(1_000n, 250_000n, 250, 1_000_000, now - 60);
    const { q, pnl } = await replay([today], today);
    expect(q("SELECT block, price_usd FROM swaps ORDER BY block")).toEqual([
      { block: 100, price_usd: 2.5 },
      { block: 101, price_usd: null },
    ]);
    expect(new Map(pnl()).get(`${TRADER_A}|${X}`)).toMatchObject({ trade_count: 1, priced_trade_count: 1 });
  });

  it("keeps an honest price on a live pool whose stored balances date from before a 100x move", async () => {
    // V3StateRefresher re-reads only recently created pools, so an older one
    // keeps the balances it was first stored with, while its last_ts and
    // price follow its swaps.
    const { indexer, q } = await setup([POOLS[0], xu3(10_000n, 25_000n, 250, 99, T - 10)]);
    // X now trades at 250: a buy of 1 X for 250 USDG.
    await indexer.handleEvent(v3Swap(100, T, TRADER_A, -1n * E18, 250n * E6, 250));
    await indexer.flush();
    expect(q("SELECT price_usd, amount_usd FROM swaps")).toEqual([{ price_usd: 250, amount_usd: 250 }]);
  });
});

describe("SwapIndexer flush in the windows after a skip-ahead past a day", () => {
  it("values the second window at the reference trade the first window's flush stored", async () => {
    const now = Math.floor(Date.now() / 1000);
    // The reference last traded six days ago, before the range the live tail skipped.
    const { env, indexer, q } = await setup([{ ...POOLS[0], lastTs: now - 6 * 86_400 }, POOLS[3]]);
    /** C buys 100 TOK for 0.1 WETH at `ts`: $250 at the reference's 2,500. */
    const buyAt = (block: number, ts: number) => ({
      ...v2Swap(TW, block, TRADER_C, { amount0In: 0n, amount1In: E18 / 10n, amount0Out: 100n * E18, amount1Out: 0n }),
      ts,
    });

    // Window 1 of the warmup, 40 s behind the wall clock.
    await indexer.handleEvent(buyAt(1_000, now - 40));
    await indexer.flush();
    // The same window's Sync on the reference lands in its flush.
    await env.repos.pairs.updateReserves(REF, (10n * E18).toString(), (25_000n * E6).toString(), 1_001, now - 39);
    // Windows 2 to 4.
    for (const [block, ts] of [[1_100, now - 30], [1_200, now - 20], [1_300, now - 10]]) {
      await indexer.handleEvent(buyAt(block, ts));
    }
    await indexer.flush();

    const usd = q("SELECT amount_usd FROM swaps ORDER BY block").map((r) => r.amount_usd);
    expect(usd[0]).toBeNull(); // the reference really was six days old then
    expect(usd.slice(1)).toEqual([250, 250, 250]);
  });
});

describe("Refill rates during the catch-up three days behind", () => {
  it("read the reference the live path prices the catch-up from, as the reconciler is wired", async () => {
    const { env, prices, indexer } = await setup();
    // The catch-up's own reference trade: 1 WETH in, 2,500 USDG out.
    await indexer.handleEvent(
      v2Swap(REF, 100, TRADER_C, { amount0In: E18, amount1In: 0n, amount0Out: 0n, amount1Out: 2_500n * E6 }),
    );
    await indexer.flush();
    const rates = new HistoricalNativeUsd({
      referencePool: (atTs) => prices.nativeUsdReferencePool(atTs),
      swaps: env.repos.swaps,
    });
    // The wall clock finds that reference three days old; the refill's own time does not.
    expect(await prices.nativeUsdReferencePool()).toBeNull();
    expect((await rates.ratesAt([T + 5])).get(T + 5)).toBeCloseTo(2500, 6);
  });
});
