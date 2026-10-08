import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

import { KNOWN_STABLECOIN_ADDRESSES, PriceService } from "../../pricing";
import { CandleRollupService } from "../../services/CandleRollupService";
import { ClampPnlRollupService } from "../../services/ClampPnlRollupService";
import { TraderRollupService } from "../../services/TraderRollupService";
import { VolumeRollupService } from "../../services/VolumeRollupService";
import { NoopLogger, makeEnv } from "../../test/kit";
import type { DecodedEvent, Pair } from "../../types";
import { SwapIndexer } from "./SwapIndexer";

/**
 * Pools quoted in a stablecoin known by address, end to end (pricing design
 * section 7, "SwapIndexer flush"): the real PriceService values each swap over
 * an in-memory SQLite store and the real rollups fold the flush. The batch is
 * a catch-up three days behind the wall clock, so every USD figure here also
 * depends on the reference being judged at the trade's block time (b1).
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

async function ingest() {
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
  for (const p of POOLS) await env.repos.pairs.upsert(p);

  const prices = new PriceService(env.repos.pairs, env.repos.tokens, {
    wrappedNative: WETH,
    stablecoins: [],
    trustedFactories: [FACTORY],
    minLiquidityNative: 0,
  } as never);
  const indexer = new SwapIndexer(
    { ensure: async (address: string) => env.repos.pairs.get(address) } as never,
    prices,
    env.repos,
    new CandleRollupService(env.repos.candles),
    new VolumeRollupService(env.repos.pairHourly),
    new TraderRollupService(env.repos.traderStats, env.repos.pairs, WETH),
    undefined,
    new NoopLogger(),
    WETH,
    [],
    new ClampPnlRollupService(),
  );
  for (const e of EVENTS) await indexer.handleEvent(e);
  await indexer.flush();

  const q = (sql: string) => env.db.db.prepare(sql).all() as Array<Record<string, unknown>>;
  /** trader_pnl rows, keyed the way both the seed and the rollup key them. */
  const pnl = () =>
    (env.db.db.prepare("SELECT * FROM trader_pnl").all() as Array<Record<string, unknown> & { trader: string; token: string }>).map(
      (r) => [`${r.trader}|${r.token}`, r] as const,
    );
  return { q, pnl };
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
