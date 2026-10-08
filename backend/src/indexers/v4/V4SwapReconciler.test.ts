import { Interface } from "ethers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AbiRegistry, EventDispatcher, LogDecoderService, LogPoller, registerDefaultAbis } from "../../indexer";
import { UNISWAP_V4_POOL_MANAGER_ABI, V4_SWAP_TOPIC } from "../../indexer/abis/uniswapV4PoolManager";
import {
  META_DEX_BACKFILL_FLOOR,
  META_DEX_LAST_BLOCK,
  resetLiveLagGateForTests,
} from "../../indexer/dexLivePriority";
import type { IExplorerLagGate } from "../../indexer/explorerLagGate";
import type { IChainClient, ILogger, LogFilter } from "../../interfaces";
import { HistoricalNativeUsd, type HistoricalValuation, type IHistoricalNativeUsd } from "../../pricing";
import { CandleRollupService } from "../../services/CandleRollupService";
import { ClampPnlRollupService } from "../../services/ClampPnlRollupService";
import { PairService } from "../../services/PairService";
import { TokenMetadataService } from "../../services/TokenMetadataService";
import { TraderRollupService } from "../../services/TraderRollupService";
import { VolumeRollupService } from "../../services/VolumeRollupService";
import { NoopLogger, makeEnv } from "../../test/kit";
import type { AppConfig, DecodedEvent, Log, Swap } from "../../types";
import { SwapIndexer } from "../swaps/SwapIndexer";
import { V4PoolIndexer } from "./V4PoolIndexer";
import {
  META_V4_SWAP_RECONCILE,
  RECONCILE_HIGH_MARGIN_BLOCKS,
  RECONCILE_RETENTION_SAFETY_HOURS,
  type IV4SwapSink,
  type ReconcileState,
  V4SwapReconciler,
  intersectRanges,
  inRanges,
  mergeRanges,
  removeRange,
  subtractRanges,
} from "./V4SwapReconciler";

/**
 * V4SwapReconciler over the REAL pipeline: in-memory SQLite DEX store, real
 * decoder, PairService, V4PoolIndexer, SwapIndexer and every rollup service.
 * "Live" ingestion is LogPoller.ingestRange over the same fake chain, so a
 * refilled swap can be compared row for row with one ingested live.
 */

const MANAGER = "0x8366a39cc670b4001a1121b8f6a443a643e40951";
const WETH = "0x0bd7d308f8e1639fab988df18a8011f41eacad73";
const TOKEN = "0x1111111111111111111111111111111111111111";
const TOKEN_Q = "0x2222222222222222222222222222222222222222";
const POOL_P = `0x${"ab".repeat(32)}`;
/** The live native/USD reference pool (a WETH/stable pool; its swaps.price is WETH per stable). */
const REF_POOL = "0x9999999999999999999999999999999999999999";
const POOL_Q = `0x${"cd".repeat(32)}`;
const TRADERS = [`0x${"a1".repeat(20)}`, `0x${"b2".repeat(20)}`, `0x${"c3".repeat(20)}`];
/** Chain time: one second per block from T0. */
const T0 = 1_790_000_000;
const iface = new Interface(UNISWAP_V4_POOL_MANAGER_ABI);
const Q96 = 1n << 96n;

function rawLog(block: number, index: number, encoded: { data: string; topics: string[] }, address = MANAGER): Log {
  return {
    blockNumber: block,
    blockHash: `0x${block.toString(16).padStart(64, "0")}`,
    transactionHash: `0x${(block * 1000 + index).toString(16).padStart(64, "0")}`,
    transactionIndex: 0,
    index,
    address,
    topics: encoded.topics,
    data: encoded.data,
    removed: false,
  } as unknown as Log;
}

function initializeLog(poolId: string, token: string, block: number, index = 0): Log {
  return rawLog(
    block,
    index,
    iface.encodeEventLog(iface.getEvent("Initialize")!, [
      poolId,
      WETH,
      token,
      3000,
      60,
      "0x0000000000000000000000000000000000000000",
      Q96,
      0,
    ]),
  );
}

/**
 * A buy (trader receives token1) or sell, with post-swap state that moves per
 * block. Amounts are dyadic (see priceStub) so every rollup SUM is exact in
 * floating point and cannot depend on the order swaps were folded in.
 */
function swapLog(poolId: string, block: number, index: number, trader: string, buy: boolean): Log {
  const weth = 2n ** 57n + BigInt(block) * 2n ** 30n;
  const tok = 5n * 2n ** 60n + BigInt(index) * 2n ** 50n;
  const amount0 = buy ? -weth : weth;
  const amount1 = buy ? tok : -tok;
  return rawLog(
    block,
    index,
    iface.encodeEventLog(iface.getEvent("Swap")!, [
      poolId,
      trader,
      amount0,
      amount1,
      Q96 + BigInt(block) * 1_000_000n + BigInt(index),
      10n ** 21n,
      0,
      3000,
    ]),
  );
}

/** A deterministic book of swaps on `poolId` across [from, to]. */
function swapBook(poolId: string, from: number, to: number, every = 3): Log[] {
  const out: Log[] = [];
  let n = 0;
  for (let b = from; b <= to; b += every) {
    out.push(swapLog(poolId, b, 1, TRADERS[n % 3], n % 2 === 0));
    // A second swap in some blocks pins (block, logIndex) ordering.
    if (n % 4 === 0) out.push(swapLog(poolId, b, 5, TRADERS[(n + 1) % 3], n % 3 !== 0));
    n++;
  }
  return out;
}

interface ChainOpts {
  logs: Log[];
  head: () => number;
  tsOf?: (block: number) => number;
  /** Ignore fromBlock (a node answering more than it was asked). */
  misbehave?: boolean;
}

function topicMatches(want: string | string[] | null | undefined, have: string | undefined): boolean {
  if (want === null || want === undefined) return true;
  const set = (Array.isArray(want) ? want : [want]).map((t) => t.toLowerCase());
  return have !== undefined && set.includes(have.toLowerCase());
}

function fakeChain(opts: ChainOpts) {
  const getLogsCalls: LogFilter[] = [];
  const client: IChainClient = {
    getBlockNumber: async () => opts.head(),
    getLogs: async (f) => {
      getLogsCalls.push(f);
      return opts.logs.filter((l) => {
        if (!opts.misbehave && l.blockNumber < f.fromBlock) return false;
        if (l.blockNumber > f.toBlock) return false;
        if (f.address) {
          const addrs = (Array.isArray(f.address) ? f.address : [f.address]).map((a) => a.toLowerCase());
          if (!addrs.includes(l.address.toLowerCase())) return false;
        }
        const topics = f.topics ?? [];
        for (let i = 0; i < topics.length; i++) {
          if (!topicMatches(topics[i], l.topics[i])) return false;
        }
        return true;
      });
    },
    getBlockTimestamp: async (n) => (opts.tsOf ?? ((b: number) => T0 + b))(n),
    call: async () => "0x",
    getBalance: async () => 0n,
    getNetwork: async () => ({ chainId: 4663, name: "robinhood" }),
  };
  return { client, getLogsCalls };
}

/** The rate a swap valued NOW gets (PriceService.getNativeUsd's role); tests move it. */
const LIVE_ETH_USD = 2048;
let liveEthUsd = LIVE_ETH_USD;

/**
 * PriceService.valueSwap semantics over the swap's own legs: valued at the
 * current rate unless a historical context is passed, in which case only that
 * rate counts. Powers of two keep every rollup SUM exact.
 */
const priceStub = {
  valueSwap: async (
    _pair: unknown,
    a0In: string,
    a1In: string,
    a0Out: string,
    a1Out: string,
    at?: HistoricalValuation,
  ) => {
    const rate = at ? at.ethUsd : liveEthUsd;
    const weth = Number(BigInt(a0In) + BigInt(a0Out)) / 2 ** 60;
    const tok = Number(BigInt(a1In) + BigInt(a1Out)) / 2 ** 60;
    const price = tok > 0 ? weth / tok : null;
    return {
      price,
      priceUsd: price !== null && rate !== null ? price * rate : null,
      amountNative: weth,
      amountUsd: rate !== null ? weth * rate : null,
    };
  },
};

/** A history that knows only one rate (the live one the reference fixtures ingest at). */
const flatRates = (rate: number | null = LIVE_ETH_USD): IHistoricalNativeUsd => ({
  ratesAt: async (ts) => new Map(ts.map((t) => [t, rate])),
});

const pollerConfig = {
  indexer: {
    logChunkSize: 1000,
    confirmations: 0,
    pollIntervalMs: 5,
    backfillBlocks: 0,
    backfillDispatchConcurrency: 3,
    liveDispatchConcurrency: 3,
    rpcMaxConcurrency: 2,
  },
} as AppConfig;

async function seedTokens(env: ReturnType<typeof makeEnv>): Promise<void> {
  for (const [address, symbol] of [
    [WETH, "WETH"],
    [TOKEN, "TOK"],
    [TOKEN_Q, "QQQ"],
  ]) {
    await env.repos.tokens.upsert({ address, symbol, name: symbol, decimals: 18, totalSupply: "0", firstSeenBlock: 0 });
  }
}

/** One indexer process over `env`: the live pipeline pieces the reconciler shares. */
function pipeline(env: ReturnType<typeof makeEnv>, client: IChainClient, logger: ILogger = new NoopLogger()) {
  const registry = new AbiRegistry(logger);
  registerDefaultAbis(registry, logger);
  registry.register("UniswapV4PoolManager", UNISWAP_V4_POOL_MANAGER_ABI);
  const decoder = new LogDecoderService(registry, logger);
  const tokenMetadata = new TokenMetadataService(env.repos.tokens, {} as never, null, logger);
  const pairService = new PairService(env.repos.pairs, tokenMetadata, {} as never, logger, { trustedFactories: [], mode: "observe" });
  const swapIndexer = new SwapIndexer(
    pairService,
    priceStub as never,
    env.repos,
    new CandleRollupService(env.repos.candles),
    new VolumeRollupService(env.repos.pairHourly),
    new TraderRollupService(env.repos.traderStats, env.repos.pairs, WETH),
    undefined,
    logger,
    WETH,
    [MANAGER],
    new ClampPnlRollupService(),
  );
  const poolIndexer = new V4PoolIndexer(pairService, [MANAGER], WETH, logger);
  const dispatcher = new EventDispatcher(logger);
  dispatcher.register(swapIndexer);
  dispatcher.register(poolIndexer);
  const poller = new LogPoller(
    client,
    decoder,
    dispatcher,
    pairService,
    env.repos.meta,
    env.repos.ingestGaps,
    registry,
    pollerConfig,
    ["Swap", "Initialize"],
    undefined,
    logger,
  );
  return { decoder, swapIndexer, poolIndexer, poller };
}

/** Wraps the real SwapIndexer, recording every id the reconciler hands it. */
function recordingSink(inner: SwapIndexer, onEvent?: (e: DecodedEvent, n: number) => void) {
  const dispatched: string[] = [];
  const sink: IV4SwapSink = {
    handleEvent: async (e, at) => {
      dispatched.push(`${e.block}-${e.logIndex}`);
      onEvent?.(e, dispatched.length);
      await inner.handleEvent(e, at);
    },
    flush: () => inner.flush(),
    unknownV4PoolDrops: () => inner.unknownV4PoolDrops(),
  };
  return { sink, dispatched };
}

const NOW_MS = (T0 + 10_000) * 1000;

function makeReconciler(
  env: ReturnType<typeof makeEnv>,
  client: IChainClient,
  decoder: LogDecoderService,
  sink: IV4SwapSink,
  over: Partial<{
    enabled: boolean;
    chunkBlocks: number;
    trailingBlocks: number;
    swapRetentionHours: number;
    explorerGate: IExplorerLagGate;
    now: () => number;
    logger: ILogger;
    rates: IHistoricalNativeUsd;
  }> = {},
) {
  return new V4SwapReconciler({
    client,
    decoder,
    sink,
    archive: env.repos.swapArchive,
    rates: over.rates ?? flatRates(),
    // Its own PairService over the shared store (knownAmong reads the cache, then pairs).
    pairs: new PairService(env.repos.pairs, {} as never, {} as never, new NoopLogger(), { trustedFactories: [], mode: "observe" }),
    gaps: env.repos.ingestGaps,
    meta: env.repos.meta,
    managers: [MANAGER],
    settings: {
      enabled: over.enabled ?? true,
      chunkBlocks: over.chunkBlocks ?? 25,
      intervalMs: 60_000,
      trailingBlocks: over.trailingBlocks ?? 0,
      swapRetentionHours: over.swapRetentionHours ?? 720,
      backfillBlocks: 0,
      pollIntervalMs: 5,
    },
    logger: over.logger ?? new NoopLogger(),
    explorerGate: over.explorerGate,
    now: over.now ?? (() => NOW_MS),
  });
}

type Row = Record<string, unknown>;
/** Every table a swap writes, in a stable order, for row-for-row comparison. */
function snapshot(env: ReturnType<typeof makeEnv>): Record<string, Row[]> {
  const q = (sql: string) => env.db.db.prepare(sql).all() as Row[];
  return {
    swaps: q("SELECT * FROM swaps ORDER BY block, log_index"),
    swap_archive: q("SELECT * FROM swap_archive ORDER BY block, log_index"),
    candles: q("SELECT * FROM candles ORDER BY pair, interval_sec, time"),
    pair_hourly: q("SELECT * FROM pair_hourly ORDER BY pair, hour"),
    pair_trader_stats: q("SELECT * FROM pair_trader_stats ORDER BY pair, trader"),
    trader_pnl: q("SELECT * FROM trader_pnl ORDER BY trader, token"),
    pairs: q("SELECT * FROM pairs ORDER BY address"),
  };
}

/** Guards the row-for-row comparisons against two equally empty stores. */
function expectPopulated(snap: Record<string, Row[]>, swaps: number): void {
  expect(snap.swaps).toHaveLength(swaps);
  expect(snap.swap_archive).toHaveLength(swaps);
  for (const table of ["candles", "pair_hourly", "pair_trader_stats", "trader_pnl", "pairs"]) {
    expect(snap[table].length, table).toBeGreaterThan(0);
  }
}

async function setWatermark(env: ReturnType<typeof makeEnv>, block: number): Promise<void> {
  await env.repos.meta.setNumber(META_DEX_LAST_BLOCK, block);
}

/** Sweep top for a book ending at `last`: the watermark sits the safety margin above it. */
const watermarkFor = (last: number) => last + RECONCILE_HIGH_MARGIN_BLOCKS + 50;

beforeEach(() => resetLiveLagGateForTests());
afterEach(() => {
  vi.useRealTimers();
  liveEthUsd = LIVE_ETH_USD;
});

describe("range helpers", () => {
  it("merge, subtract, intersect, remove and membership agree", () => {
    expect(mergeRanges([[5, 9], [1, 3], [4, 4], [20, 30], [25, 26]])).toEqual([
      [1, 9],
      [20, 30],
    ]);
    const cut: Array<[number, number]> = [
      [10, 19],
      [30, 39],
    ];
    expect(subtractRanges([0, 50], cut)).toEqual([
      [0, 9],
      [20, 29],
      [40, 50],
    ]);
    expect(subtractRanges([12, 15], cut)).toEqual([]);
    expect(intersectRanges([15, 35], cut)).toEqual([
      [15, 19],
      [30, 35],
    ]);
    expect(removeRange([[0, 50]], [10, 20])).toEqual([
      [0, 9],
      [21, 50],
    ]);
    expect(inRanges(cut, 10)).toBe(true);
    expect(inRanges(cut, 25)).toBe(false);
    expect(inRanges(cut, 39)).toBe(true);
  });
});

describe("repository reads the reconciler leans on (SQLite)", () => {
  it("archive keysInBlockRange reads a block window, and the filtered form honours pairs + ts", async () => {
    const env = makeEnv();
    const base = { txHash: "0xt", trader: "0xs", side: "buy", amountUsd: 1, amountNative: 1, priceUsd: 1 };
    await env.repos.swapArchive.insertMany([
      { ...base, txHash: "0x10", pair: "0xaa", block: 10, logIndex: 0, ts: 100 },
      { ...base, txHash: "0x11", pair: "0xbb", block: 11, logIndex: 0, ts: 110 },
      { ...base, txHash: "0x12", pair: "0xaa", block: 12, logIndex: 3, ts: 120 },
      { ...base, txHash: "0x13", pair: "0xaa", block: 13, logIndex: 0, ts: 130 },
    ]);
    expect((await env.repos.swapArchive.keysInBlockRange(10, 12)).sort()).toEqual(["10-0", "11-0", "12-3"]);
    expect(
      (await env.repos.swapArchive.keysInBlockRange(10, 13, { pairs: ["0xAA"], fromTs: 0, toTs: 125 })).sort(),
    ).toEqual(["10-0", "12-3"]);
    expect(await env.repos.swapArchive.keysInBlockRange(10, 13, { pairs: [], fromTs: 0, toTs: 999 })).toEqual([]);
  });

  it("swaps priceTrail returns the latest qualifying rows before the span, then the span, ascending", async () => {
    const env = makeEnv();
    const row = (block: number, ts: number, price: number | null, amountNative: number, pair = REF_POOL): Swap => ({
      id: `${block}-0`,
      pair,
      block,
      ts,
      txHash: `0x${block}`,
      logIndex: 0,
      sender: "0xs",
      recipient: "",
      amount0In: "1",
      amount1In: "0",
      amount0Out: "0",
      amount1Out: "1",
      price,
      priceUsd: null,
      amountNative,
      amountUsd: null,
    });
    await env.repos.swaps.insertMany([
      row(1, 10, 0.1, 1), // below the lookback floor
      row(2, 50, 0.2, 1),
      row(3, 60, 0.3, 0.001), // dust: below minNative
      row(4, 70, null, 1), // unpriced
      row(5, 80, 0.5, 1),
      row(6, 90, 0.6, 1),
      row(7, 100, 0.7, 1),
      row(8, 150, 0.8, 1),
      row(9, 201, 0.9, 1), // past the span
      row(10, 120, 0.4, 1, "0xother"),
    ]);
    const out = await env.repos.swaps.priceTrail(
      REF_POOL.toUpperCase(),
      { lookbackFromTs: 40, fromTs: 100, toTs: 200 },
      { minNative: 0.01, before: 2, limit: 10 },
    );
    expect(out).toEqual([
      { ts: 80, price: 0.5, block: 5, logIndex: 0 },
      { ts: 90, price: 0.6, block: 6, logIndex: 0 },
      { ts: 100, price: 0.7, block: 7, logIndex: 0 },
      { ts: 150, price: 0.8, block: 8, logIndex: 0 },
    ]);
  });

});

describe("SwapIndexer unknown-pool drop", () => {
  it("drops, counts and logs at info (rate-limited) — never buffers the swap", async () => {
    const env = makeEnv();
    await seedTokens(env);
    const infos: Array<{ msg: string; meta: unknown }> = [];
    const logger = new NoopLogger();
    logger.info = (msg: string, meta?: unknown) => void infos.push({ msg, meta });
    const { client } = fakeChain({ logs: [], head: () => 0 });
    const { swapIndexer, decoder } = pipeline(env, client, logger);
    for (let i = 0; i < 3; i++) {
      await swapIndexer.handleEvent({ ...decoder.decode(swapLog(POOL_Q, 100 + i, 1, TRADERS[0], true))!, ts: T0 });
    }
    await swapIndexer.flush();
    expect(swapIndexer.unknownV4PoolDrops()).toBe(3);
    expect(await env.repos.swaps.count()).toBe(0);
    const drops = infos.filter((l) => l.msg.includes("pool not registered yet"));
    expect(drops).toHaveLength(1);
    expect(drops[0].meta).toMatchObject({ block: 100, droppedSinceBoot: 1 });
  });
});

/**
 * The incident shape: the pool's Initialize sits in a skipped range, the live
 * tail drops every swap on it, gap replay later registers the pool.
 */
async function droppedThenRegistered(book: Log[], initBlock: number, liveFrom: number, liveTo: number) {
  const env = makeEnv();
  await seedTokens(env);
  const logs = [initializeLog(POOL_P, TOKEN, initBlock), ...book];
  const chain = fakeChain({ logs, head: () => watermarkFor(liveTo) });
  const live = pipeline(env, chain.client);
  // Live tail over the swaps while the Initialize block is still owed.
  await live.poller.ingestRange(liveFrom, liveTo);
  expect(await env.repos.swaps.count()).toBe(0);
  expect(live.swapIndexer.unknownV4PoolDrops()).toBe(book.length);
  // Gap replay of the Initialize block registers the pool — and nothing else.
  await live.poller.ingestRange(initBlock, initBlock);
  expect(await env.repos.pairs.get(POOL_P.slice(0, 42))).toBeDefined();
  expect(await env.repos.swaps.count()).toBe(0);
  await setWatermark(env, watermarkFor(liveTo));
  return { env, chain, live, logs };
}

/** The same chain ingested live with the pool known from the start. */
async function liveReference(logs: Log[], from: number, to: number) {
  const env = makeEnv();
  await seedTokens(env);
  const chain = fakeChain({ logs, head: () => watermarkFor(to) });
  const live = pipeline(env, chain.client);
  await live.poller.ingestRange(from, to);
  return env;
}

describe("V4SwapReconciler — refill through the live path", () => {
  it("(b) refilled swaps produce exactly the rows live ingestion produces, across many chunks", async () => {
    const book = swapBook(POOL_P, 1001, 1200);
    const { env, chain, live, logs } = await droppedThenRegistered(book, 1000, 1001, 1200);
    const { sink, dispatched } = recordingSink(live.swapIndexer);
    const rec = makeReconciler(env, chain.client, live.decoder, sink, { chunkBlocks: 25 });
    rec.arm();

    expect(await rec.runOnce()).toBe("full-done");

    const reference = await liveReference(logs, 1000, 1200);
    const snap = snapshot(env);
    expectPopulated(snap, book.length);
    expect(snap).toEqual(snapshot(reference));
    expect(dispatched).toHaveLength(book.length);
    // Chain order across the whole sweep, not just within a chunk.
    const order = dispatched.map((id) => id.split("-").map(Number));
    for (let i = 1; i < order.length; i++) {
      expect(order[i][0] > order[i - 1][0] || (order[i][0] === order[i - 1][0] && order[i][1] > order[i - 1][1])).toBe(
        true,
      );
    }
    expect(rec.status().totals).toMatchObject({ refilled: book.length, skippedUnknown: 0, present: 0 });
  });

  it("(a) a swap already stored is never re-dispatched — only the missing ones are", async () => {
    const book = swapBook(POOL_P, 1001, 1200);
    const logs = [initializeLog(POOL_P, TOKEN, 1000), ...book];
    // Everything below 1100 was ingested live with the pool known.
    const env = await liveReference(logs, 1000, 1100);
    const chain = fakeChain({ logs, head: () => watermarkFor(1200) });
    await setWatermark(env, watermarkFor(1200));
    const live = pipeline(env, chain.client);
    const before = snapshot(env);
    const { sink, dispatched } = recordingSink(live.swapIndexer);
    const rec = makeReconciler(env, chain.client, live.decoder, sink);
    rec.arm();
    await rec.runOnce();

    const expectedMissing = book.filter((l) => l.blockNumber > 1100).map((l) => `${l.blockNumber}-${l.index}`);
    expect(dispatched).toEqual(expectedMissing);
    const storedBefore = new Set(before.swaps.map((r) => r.id as string));
    expect(dispatched.some((id) => storedBefore.has(id))).toBe(false);
    // And the rows that were already there are byte-identical (no rollup re-applied).
    const reference = await liveReference(logs, 1000, 1200);
    expect(snapshot(env)).toEqual(snapshot(reference));

    // A second pass over a complete store dispatches nothing at all.
    const again = recordingSink(live.swapIndexer);
    const rec2 = makeReconciler(env, chain.client, live.decoder, again.sink);
    await env.repos.meta.set(META_V4_SWAP_RECONCILE, "");
    rec2.arm();
    await rec2.runOnce();
    expect(again.dispatched).toEqual([]);
    expect(rec2.status().totals.present).toBe(book.length);
  });

  it("(c) nothing below the retention-safe bound is dispatched, even when the node returns it", async () => {
    // One minute per block: 72h retention − 6h margin = 3,960 blocks before "now".
    const tsOf = (b: number) => T0 + b * 60;
    const now = () => (T0 + 10_000 * 60) * 1000;
    const firstSafe = 10_000 - (72 - RECONCILE_RETENTION_SAFETY_HOURS) * 60;
    const book = [...swapBook(POOL_P, 5_000, 5_300, 7), ...swapBook(POOL_P, 7_000, 7_300, 7)];
    const env = makeEnv();
    await seedTokens(env);
    const logs = [initializeLog(POOL_P, TOKEN, 100), ...book];
    const chain = fakeChain({ logs, head: () => 10_000, tsOf, misbehave: true });
    const live = pipeline(env, chain.client);
    await live.poller.ingestRange(100, 100);
    await setWatermark(env, 10_000);
    const { sink, dispatched } = recordingSink(live.swapIndexer);
    const rec = makeReconciler(env, chain.client, live.decoder, sink, {
      swapRetentionHours: 72,
      now,
      chunkBlocks: 500,
    });
    rec.arm();
    await rec.runOnce();

    expect(dispatched.length).toBeGreaterThan(0);
    expect(dispatched.every((id) => Number(id.split("-")[0]) >= firstSafe)).toBe(true);
    expect(dispatched).toEqual(book.filter((l) => l.blockNumber >= 7_000).map((l) => `${l.blockNumber}-${l.index}`));
    // It never even asks for a block below the bound.
    const sweepCalls = chain.getLogsCalls.filter((f) => f.address !== undefined);
    expect(sweepCalls.every((f) => f.fromBlock >= firstSafe)).toBe(true);
    expect(sweepCalls[0].fromBlock).toBe(firstSafe);
    const rows = env.db.db.prepare("SELECT MIN(block) AS b, MIN(ts) AS t FROM swaps").get() as { b: number; t: number };
    expect(rows.b).toBeGreaterThanOrEqual(firstSafe);
    expect(rows.t).toBeGreaterThanOrEqual(now() / 1000 - (72 - RECONCILE_RETENTION_SAFETY_HOURS) * 3600);
  });

  it("(c) follows the retention bound as it moves DURING a long sweep (chunk start and per-swap ts)", async () => {
    const tsOf = (b: number) => T0 + b * 60;
    let nowMs = (T0 + 10_000 * 60) * 1000;
    const cutoffTs = () => Math.floor(nowMs / 1000) - (72 - RECONCILE_RETENTION_SAFETY_HOURS) * 3600;
    const cutoffBlock = () => Math.ceil((cutoffTs() - T0) / 60);
    const env = makeEnv();
    await seedTokens(env);
    const book = swapBook(POOL_P, 6_000, 8_000, 5);
    const chain = fakeChain({ logs: [initializeLog(POOL_P, TOKEN, 100), ...book], head: () => 10_000, tsOf });
    const live = pipeline(env, chain.client);
    await live.poller.ingestRange(100, 100);
    await setWatermark(env, 10_000);

    // Wall clock advances inside every sweep getLogs; the third call stalls
    // ten hours (a long gate hold), so the bound overtakes the cursor.
    const calls: Array<{ from: number; bound: number }> = [];
    const inner = chain.client.getLogs;
    chain.client.getLogs = async (f) => {
      calls.push({ from: f.fromBlock, bound: cutoffBlock() });
      nowMs += (calls.length === 3 ? 10 : 1.5) * 3600_000;
      return inner(f);
    };
    const violations: string[] = [];
    const { sink, dispatched } = recordingSink(live.swapIndexer, (e) => {
      if (e.ts < cutoffTs()) violations.push(`${e.block}-${e.logIndex}`);
    });
    const rec = makeReconciler(env, chain.client, live.decoder, sink, {
      swapRetentionHours: 72,
      now: () => nowMs,
      chunkBlocks: 200,
    });
    rec.arm();
    await rec.runOnce();

    expect(violations).toEqual([]);
    expect(dispatched.length).toBeGreaterThan(0);
    expect(rec.status().totals.belowRetention).toBeGreaterThan(0);
    expect(calls.every((c) => c.from >= c.bound)).toBe(true);
    // The chunk after the stall jumped up to the moved bound instead of crawling.
    expect(calls[3].from).toBe(calls[3].bound);
  });

  it("(c) has no window at all when retention does not exceed the safety margin", async () => {
    const env = makeEnv();
    const chain = fakeChain({ logs: [], head: () => 10_000 });
    await setWatermark(env, 10_000);
    const live = pipeline(env, chain.client);
    const rec = makeReconciler(env, chain.client, live.decoder, recordingSink(live.swapIndexer).sink, {
      swapRetentionHours: RECONCILE_RETENTION_SAFETY_HOURS,
    });
    rec.arm();
    expect(await rec.runOnce()).toBe("no-window");
    expect(chain.getLogsCalls).toHaveLength(0);
  });
});

describe("V4SwapReconciler — late pools (the structural guarantee)", () => {
  it("(d) an unknown pool is skipped and counted, never inserted — and refilled once registered", async () => {
    const env = makeEnv();
    await seedTokens(env);
    const book = swapBook(POOL_Q, 1001, 1100);
    const initQ = initializeLog(POOL_Q, TOKEN_Q, 900);
    const chain = fakeChain({ logs: [initQ, ...book], head: () => watermarkFor(1100) });
    await setWatermark(env, watermarkFor(1100));
    const live = pipeline(env, chain.client);
    const { sink, dispatched } = recordingSink(live.swapIndexer);
    const rec = makeReconciler(env, chain.client, live.decoder, sink);
    rec.arm();

    expect(await rec.runOnce()).toBe("full-done");
    expect(dispatched).toEqual([]);
    expect(await env.repos.swaps.count()).toBe(0);
    expect(rec.status().totals.skippedUnknown).toBe(book.length);
    const st = JSON.parse((await env.repos.meta.get(META_V4_SWAP_RECONCILE))!) as ReconcileState;
    expect(st.dirty[POOL_Q]).toEqual([1001, book[book.length - 1].blockNumber]);

    // Still unknown on a trailing pass: still nothing written.
    expect(await rec.runOnce()).toBe("trailing-done");
    expect(dispatched).toEqual([]);

    // The pool's Initialize is finally ingested (gap replay / backfill).
    await live.poolIndexer.handleEvent({ ...live.decoder.decode(initQ)!, ts: T0 + 900 });
    chain.getLogsCalls.length = 0;
    expect(await rec.runOnce()).toBe("trailing-done");
    expect(dispatched).toEqual(book.map((l) => `${l.blockNumber}-${l.index}`));
    expect(await env.repos.swaps.count()).toBe(book.length);
    // The refill asked for THIS pool only (topic1 filter), not the whole chain.
    const refillCalls = chain.getLogsCalls.filter((f) => Array.isArray(f.topics?.[1]));
    expect(refillCalls.length).toBeGreaterThan(0);
    expect(refillCalls.every((f) => (f.topics?.[1] as string[]).includes(POOL_Q))).toBe(true);
    expect(rec.status().dirtyPools).toBe(0);

    // Row-for-row what live ingestion with the pool known would have written.
    const reference = await liveReference([initQ, ...book], 900, 1100);
    expectPopulated(snapshot(env), book.length);
    expect(snapshot(env)).toEqual(snapshot(reference));
  });

  it("leaves owed gap ranges to GapReplayer, then reconciles them once drained", async () => {
    const book = swapBook(POOL_P, 1001, 1200);
    const { env, chain, live } = await droppedThenRegistered(book, 1000, 1001, 1200);
    await env.repos.ingestGaps.record({ fromBlock: 1050, toBlock: 1099, createdTs: 1 });
    await env.repos.ingestGaps.record({ fromBlock: 1150, toBlock: 1159, createdTs: 1 });
    await env.repos.ingestGaps.park(1150, 1159);
    const owed = (b: number) => (b >= 1050 && b <= 1099) || (b >= 1150 && b <= 1159);
    const { sink, dispatched } = recordingSink(live.swapIndexer);
    const rec = makeReconciler(env, chain.client, live.decoder, sink);
    rec.arm();

    await rec.runOnce();
    expect(dispatched.some((id) => owed(Number(id.split("-")[0])))).toBe(false);
    expect(dispatched).toEqual(book.filter((l) => !owed(l.blockNumber)).map((l) => `${l.blockNumber}-${l.index}`));
    const st = JSON.parse((await env.repos.meta.get(META_V4_SWAP_RECONCILE))!) as ReconcileState;
    expect(st.deferred).toEqual([
      [1050, 1099],
      [1150, 1159],
    ]);

    // GapReplayer drains the pending row (deleted); the parked one stays owed.
    await env.repos.ingestGaps.delete(1050, 1099);
    dispatched.length = 0;
    await rec.runOnce();
    expect(dispatched).toEqual(
      book.filter((l) => l.blockNumber >= 1050 && l.blockNumber <= 1099).map((l) => `${l.blockNumber}-${l.index}`),
    );
    const st2 = JSON.parse((await env.repos.meta.get(META_V4_SWAP_RECONCILE))!) as ReconcileState;
    expect(st2.deferred).toEqual([[1150, 1159]]);
  });

  it("trader_pnl: a refilled swap older than the row's newest trade is refused and marks it stale", async () => {
    // Trader 0 trades the pool live at 1300 (pool known by then); its earlier
    // swaps at 1001.. were dropped and are refilled AFTER — out of chain order.
    const book = swapBook(POOL_P, 1001, 1060);
    const late = swapLog(POOL_P, 1300, 2, TRADERS[0], true);
    const { env, chain, live } = await droppedThenRegistered(book, 1000, 1001, 1060);
    chain.client.getLogs = ((orig) => async (f: LogFilter) => {
      const out = await orig(f);
      return f.fromBlock <= 1300 && f.toBlock >= 1300 ? [...out, late] : out;
    })(chain.client.getLogs);
    await live.poller.ingestRange(1300, 1300);
    await setWatermark(env, watermarkFor(1300));
    const before = env.db.db.prepare("SELECT * FROM trader_pnl WHERE trader = ?").get(TRADERS[0]) as Row;
    expect(before).toMatchObject({ trade_count: 1, stale: 0, last_block: 1300 });

    const rec = makeReconciler(env, chain.client, live.decoder, recordingSink(live.swapIndexer).sink);
    rec.arm();
    await rec.runOnce();

    const after = env.db.db.prepare("SELECT * FROM trader_pnl WHERE trader = ?").get(TRADERS[0]) as Row;
    const refilledForTrader = book.filter(
      (l) => (live.decoder.decode(l)!.args.sender as string).toLowerCase() === TRADERS[0],
    ).length;
    // Counted, never scored: PnL state is exactly what the 1300 trade left.
    expect(after).toMatchObject({
      stale: 1,
      last_block: 1300,
      trade_count: 1 + refilledForTrader,
      bought_qty: before.bought_qty,
      bought_usd: before.bought_usd,
      sold_qty: before.sold_qty,
      realized_pnl: before.realized_pnl,
      position_qty: before.position_qty,
      priced_trade_count: before.priced_trade_count,
    });
    // The refilled swaps are in the archive, which is what a reseed replays in order.
    const archived = env.db.db.prepare("SELECT COUNT(*) AS c FROM swap_archive").get() as { c: number };
    expect(archived.c).toBe(book.length + 1);
  });
});

describe("V4SwapReconciler — checkpoint, resume, gates, inert", () => {
  it("(e) a crash mid-sweep resumes without repeating any chunk's writes", async () => {
    const book = swapBook(POOL_P, 1001, 1200);
    const { env, chain, live, logs } = await droppedThenRegistered(book, 1000, 1001, 1200);
    const total: string[] = [];

    // Process 1 dies inside chunk 4 (after three chunks committed, before any
    // checkpoint was written).
    let crashAfter = -1;
    const first = recordingSink(live.swapIndexer, (e) => {
      total.push(`${e.block}-${e.logIndex}`);
      if (crashAfter < 0 && e.block >= 1076) crashAfter = total.length;
      if (crashAfter > 0) throw new Error("process killed");
    });
    const rec1 = makeReconciler(env, chain.client, live.decoder, first.sink);
    rec1.arm();
    await expect(rec1.runOnce()).rejects.toThrow("process killed");
    expect(await env.repos.meta.get(META_V4_SWAP_RECONCILE)).toBeUndefined();
    const committed = (env.db.db.prepare("SELECT id FROM swaps").all() as Array<{ id: string }>).map((r) => r.id);
    expect(committed.length).toBeGreaterThan(0);

    // Process 2: fresh memory (new SwapIndexer, new reconciler), same database.
    const fresh = pipeline(env, chain.client);
    const second = recordingSink(fresh.swapIndexer);
    const rec2 = makeReconciler(env, chain.client, fresh.decoder, second.sink);
    rec2.arm();
    expect(await rec2.runOnce()).toBe("full-done");

    const committedSet = new Set(committed);
    expect(second.dispatched.some((id) => committedSet.has(id))).toBe(false);
    const reference = await liveReference(logs, 1000, 1200);
    expectPopulated(snapshot(env), book.length);
    expect(snapshot(env)).toEqual(snapshot(reference));
  });

  it("(e) a graceful stop persists the frontier and the next process resumes there", async () => {
    const book = swapBook(POOL_P, 1001, 1200);
    const { env, chain, live, logs } = await droppedThenRegistered(book, 1000, 1001, 1200);
    const handle: { rec?: V4SwapReconciler } = {};
    const first = recordingSink(live.swapIndexer, (e) => {
      if (e.block >= 1060) void handle.rec?.stop();
    });
    const rec1 = makeReconciler(env, chain.client, live.decoder, first.sink);
    handle.rec = rec1;
    rec1.arm();
    expect(await rec1.runOnce()).toBe("stopped");
    const st = JSON.parse((await env.repos.meta.get(META_V4_SWAP_RECONCILE))!) as ReconcileState;
    expect(st.mode).toBe("full");
    // The interrupted chunk [1050, 1074] is NOT marked done (no mid-chunk checkpoint).
    expect(st.frontier).toBe(1050);

    await live.swapIndexer.flush();
    chain.getLogsCalls.length = 0;
    const second = recordingSink(live.swapIndexer);
    const rec2 = makeReconciler(env, chain.client, live.decoder, second.sink);
    rec2.arm();
    expect(await rec2.runOnce()).toBe("full-done");
    expect(chain.getLogsCalls.find((f) => f.address !== undefined)?.fromBlock).toBe(1050);
    const firstSet = new Set(first.dispatched);
    expect(second.dispatched.some((id) => firstSet.has(id))).toBe(false);
    const reference = await liveReference(logs, 1000, 1200);
    expect(snapshot(env)).toEqual(snapshot(reference));
  });

  it("(f) the DEX live-lag gate holds every chunk while the tail is behind", async () => {
    const book = swapBook(POOL_P, 1001, 1100);
    const { env, chain, live } = await droppedThenRegistered(book, 1000, 1001, 1100);
    let head = watermarkFor(1100) + 5_000;
    chain.client.getBlockNumber = async () => head;
    const { sink, dispatched } = recordingSink(live.swapIndexer);
    const rec = makeReconciler(env, chain.client, live.decoder, sink);
    rec.arm();
    chain.getLogsCalls.length = 0;

    const run = rec.runOnce();
    await new Promise((r) => setTimeout(r, 60));
    expect(chain.getLogsCalls).toHaveLength(0);
    expect(dispatched).toEqual([]);
    head = watermarkFor(1100);
    expect(await run).toBe("full-done");
    expect(dispatched).toHaveLength(book.length);
  });

  it("(f) the explorer-lag gate is consulted first and a stop inside it writes nothing", async () => {
    const book = swapBook(POOL_P, 1001, 1100);
    const { env, chain, live } = await droppedThenRegistered(book, 1000, 1001, 1100);
    const order: string[] = [];
    chain.client.getBlockNumber = ((orig) => async () => {
      order.push("dex");
      return orig();
    })(chain.client.getBlockNumber);
    let allow = false;
    const explorerGate: IExplorerLagGate = {
      waitWhileBehind: async () => {
        order.push("explorer");
        return allow;
      },
    };
    const { sink, dispatched } = recordingSink(live.swapIndexer);
    const rec = makeReconciler(env, chain.client, live.decoder, sink, { explorerGate });
    rec.arm();
    chain.getLogsCalls.length = 0;
    expect(await rec.runOnce()).toBe("stopped");
    expect(chain.getLogsCalls).toHaveLength(0);
    expect(dispatched).toEqual([]);

    allow = true;
    order.length = 0;
    expect(await rec.runOnce()).toBe("full-done");
    expect(order.slice(0, 2)).toEqual(["explorer", "dex"]);
    expect(dispatched).toHaveLength(book.length);
  });

  it("(g) disabled = inert: no timer, no chain call, no store access", async () => {
    vi.useFakeTimers();
    let touched = 0;
    const count = <T>(v: T) => {
      touched++;
      return v;
    };
    const client = {
      getBlockNumber: async () => count(0),
      getLogs: async () => count([]),
      getBlockTimestamp: async () => count(0),
    } as unknown as IChainClient;
    const meta = {
      get: async () => count(undefined),
      set: async () => void count(0),
      getNumber: async () => count(undefined),
      setNumber: async () => void count(0),
    };
    const rec = new V4SwapReconciler({
      client,
      decoder: { decode: () => count(null) },
      sink: { handleEvent: async () => void count(0), flush: async () => void count(0) },
      archive: { keysInBlockRange: async () => count([]) },
      rates: { ratesAt: async () => count(new Map()) },
      pairs: { knownAmong: async () => count(new Set<string>()) },
      gaps: { listAll: async () => count([]) },
      meta,
      managers: [MANAGER],
      settings: {
        enabled: false,
        chunkBlocks: 2000,
        intervalMs: 60_000,
        trailingBlocks: 0,
        swapRetentionHours: 720,
        backfillBlocks: 0,
        pollIntervalMs: 5,
      },
      logger: new NoopLogger(),
    });
    await rec.start();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(touched).toBe(0);
  });

  it("never runs concurrently with itself", async () => {
    const book = swapBook(POOL_P, 1001, 1100);
    const { env, chain, live } = await droppedThenRegistered(book, 1000, 1001, 1100);
    const rec = makeReconciler(env, chain.client, live.decoder, recordingSink(live.swapIndexer).sink);
    rec.arm();
    const [a, b] = await Promise.all([rec.runOnce(), rec.runOnce()]);
    expect([a, b].sort()).toEqual(["busy", "full-done"]);
  });

  it("checks only the v4 Swap topic from the configured managers", async () => {
    const book = swapBook(POOL_P, 1001, 1100);
    const spoof = rawLog(1050, 9, iface.encodeEventLog(iface.getEvent("Swap")!, [POOL_P, TRADERS[0], -1n, 1n, Q96, 1n, 0, 0]), TOKEN);
    const { env, chain, live } = await droppedThenRegistered(book, 1000, 1001, 1100);
    chain.client.getLogs = ((orig) => async (f: LogFilter) => [...(await orig(f)), spoof])(chain.client.getLogs);
    const { sink, dispatched } = recordingSink(live.swapIndexer);
    const rec = makeReconciler(env, chain.client, live.decoder, sink);
    rec.arm();
    await rec.runOnce();
    expect(dispatched).not.toContain("1050-9");
    const sweepCalls = chain.getLogsCalls.filter((f) => f.address !== undefined);
    expect(sweepCalls.every((f) => f.topics?.[0] === V4_SWAP_TOPIC)).toBe(true);
    expect(sweepCalls.every((f) => JSON.stringify(f.address) === JSON.stringify([MANAGER]))).toBe(true);
  });
});

/** Sums every additive rollup, so a double application shows up as a number. */
function rollupTotals(env: ReturnType<typeof makeEnv>) {
  const one = (sql: string) => (env.db.db.prepare(sql).get() as { n: number }).n;
  return {
    swaps: one("SELECT COUNT(*) AS n FROM swaps"),
    archive: one("SELECT COUNT(*) AS n FROM swap_archive"),
    hourlyTx: one("SELECT COALESCE(SUM(tx_count), 0) AS n FROM pair_hourly"),
    hourlyVolUsd: one("SELECT COALESCE(SUM(volume_usd), 0) AS n FROM pair_hourly"),
    candleVol: one("SELECT COALESCE(SUM(volume), 0) AS n FROM candles WHERE interval_sec = 3600"),
    traderStats: one("SELECT COALESCE(SUM(buy_count + sell_count), 0) AS n FROM pair_trader_stats"),
    pnlTrades: one("SELECT COALESCE(SUM(trade_count), 0) AS n FROM trader_pnl"),
  };
}

describe("V4SwapReconciler — dedupe survives any retention history", () => {
  // One minute per block; "now" is block 10,000.
  const tsOf = (b: number) => T0 + b * 60;
  const nowMs = (T0 + 10_000 * 60) * 1000;

  /** Every swap ingested live with the pool known, then SwapPruner at `pruneHours`. */
  async function ingestedThenPruned(pruneHours: number, neverIngested: Log[] = []) {
    const env = makeEnv();
    await seedTokens(env);
    const book = [...swapBook(POOL_P, 5_000, 5_300, 7), ...swapBook(POOL_P, 7_000, 7_300, 7)];
    const logs = [initializeLog(POOL_P, TOKEN, 100), ...book];
    const chain = fakeChain({ logs, head: () => 10_000, tsOf });
    const live = pipeline(env, chain.client);
    await live.poller.ingestRange(100, 7_300);
    // Swaps the node has but the store never saw (dropped while the pool was unknown).
    logs.push(...neverIngested);
    await setWatermark(env, 10_000);
    await env.repos.meta.setNumber(META_DEX_BACKFILL_FLOOR, 100);
    const ingested = rollupTotals(env);
    // SwapPruner.prune's cutoff under the OLD retention (SwapPruner.ts).
    await env.repos.swaps.pruneOlderThanChunk(Math.floor(nowMs / 1000) - pruneHours * 3600, 1_000_000);
    const pruned = rollupTotals(env);
    expect(pruned.swaps).toBeLessThan(ingested.swaps);
    expect({ ...pruned, swaps: ingested.swaps }).toEqual(ingested); // the prune leaves every rollup alone
    return { env, chain, live, book, pruned };
  }

  async function reconcile(
    setup: Awaited<ReturnType<typeof ingestedThenPruned>>,
    swapRetentionHours: number,
  ): Promise<string[]> {
    const { sink, dispatched } = recordingSink(setup.live.swapIndexer);
    const rec = makeReconciler(setup.env, setup.chain.client, setup.live.decoder, sink, {
      swapRetentionHours,
      now: () => nowMs,
      chunkBlocks: 500,
    });
    rec.arm();
    expect(await rec.runOnce()).toBe("full-done");
    return dispatched;
  }

  it("raising SWAP_RETENTION_HOURS after a prune re-applies no rollup of an already-pruned swap", async () => {
    const setup = await ingestedThenPruned(72);
    expect(await reconcile(setup, 144)).toEqual([]);
    expect(rollupTotals(setup.env)).toEqual(setup.pruned);
  });

  it("SWAP_RETENTION_HOURS=0 after a prune sweeps from the floor and still re-applies nothing", async () => {
    const setup = await ingestedThenPruned(72);
    expect(await reconcile(setup, 0)).toEqual([]);
    expect(rollupTotals(setup.env)).toEqual(setup.pruned);
  });

  it("still refills a genuinely missing swap in the band a raised retention exposes", async () => {
    const lost = swapLog(POOL_P, 5_150, 9, TRADERS[2], true);
    const setup = await ingestedThenPruned(72, [lost]);
    expect(await reconcile(setup, 144)).toEqual(["5150-9"]);
    const after = rollupTotals(setup.env);
    expect(after.archive).toBe(setup.pruned.archive + 1);
    expect(after.hourlyTx).toBe(setup.pruned.hourlyTx + 1);
    expect(after.pnlTrades).toBe(setup.pruned.pnlTrades + 1);
  });
});

describe("V4SwapReconciler — coverage follows the window downward", () => {
  // One minute per block; "now" is block 10,000. With the 6h margin the
  // window's low is block 6,040 at 72h retention and block 1,720 at 144h.
  const tsOf = (b: number) => T0 + b * 60;
  const nowMs = (T0 + 10_000 * 60) * 1000;
  const LOW_72 = 10_000 - (72 - RECONCILE_RETENTION_SAFETY_HOURS) * 60;
  const LOW_144 = 10_000 - (144 - RECONCILE_RETENTION_SAFETY_HOURS) * 60;
  const ids = (logs: Log[]) => logs.map((l) => `${l.blockNumber}-${l.index}`);

  /** A store whose pool is known (or not) and none of whose `book` swaps was ever ingested. */
  async function neverIngested(poolId: string, token: string, from: number, to: number, registered: boolean) {
    const env = makeEnv();
    await seedTokens(env);
    const book = swapBook(poolId, from, to, 10);
    const init = initializeLog(poolId, token, 100);
    const chain = fakeChain({ logs: [init, ...book], head: () => 10_000, tsOf });
    const live = pipeline(env, chain.client);
    if (registered) await live.poller.ingestRange(100, 100);
    await setWatermark(env, 10_000);
    return { env, chain, live, book, init };
  }

  /** One process: a fresh reconciler (fresh memory) over the same store, one pass. */
  async function pass(setup: Awaited<ReturnType<typeof neverIngested>>, swapRetentionHours: number) {
    const { sink, dispatched } = recordingSink(setup.live.swapIndexer);
    const rec = makeReconciler(setup.env, setup.chain.client, setup.live.decoder, sink, {
      swapRetentionHours,
      now: () => nowMs,
      chunkBlocks: 500,
    });
    rec.arm();
    const outcome = await rec.runOnce();
    return { outcome, dispatched, rec };
  }

  it("a raised retention sweeps the newly exposed blocks below an earlier pass's low", async () => {
    const setup = await neverIngested(POOL_P, TOKEN, 1_000, 7_900, true);
    const first = await pass(setup, 72);
    expect(first.outcome).toBe("full-done");
    expect(first.dispatched).toEqual(ids(setup.book.filter((l) => l.blockNumber >= LOW_72)));

    // The owner raises retention (audit owner action 2(c)); restart.
    const second = await pass(setup, 144);
    expect(second.outcome).toBe("trailing-done");
    expect(second.dispatched).toEqual(
      ids(setup.book.filter((l) => l.blockNumber >= LOW_144 && l.blockNumber < LOW_72)),
    );
    expect(second.rec.status().deferredBlocks).toBe(0);

    // Exactly once each: nothing left, nothing doubled.
    expect((await pass(setup, 144)).dispatched).toEqual([]);
    const inWindow = setup.book.filter((l) => l.blockNumber >= LOW_144).length;
    expect(rollupTotals(setup.env)).toMatchObject({ swaps: inWindow, archive: inWindow, hourlyTx: inWindow });
  });

  it("a retention raised while the first full sweep is still running is swept once that sweep ends", async () => {
    // Production order: deploy (full sweep starts at the deploy-time window),
    // then the owner raises retention and restarts mid-sweep.
    const setup = await neverIngested(POOL_P, TOKEN, 1_000, 7_900, true);
    const handle: { rec?: V4SwapReconciler } = {};
    const first = recordingSink(setup.live.swapIndexer, (e) => {
      if (e.block >= 7_000) void handle.rec?.stop();
    });
    const rec1 = makeReconciler(setup.env, setup.chain.client, setup.live.decoder, first.sink, {
      swapRetentionHours: 72,
      now: () => nowMs,
      chunkBlocks: 500,
    });
    handle.rec = rec1;
    rec1.arm();
    expect(await rec1.runOnce()).toBe("stopped");
    await setup.live.swapIndexer.flush(); // the live tail's own flush commits the shared buffer
    expect((JSON.parse((await setup.env.repos.meta.get(META_V4_SWAP_RECONCILE))!) as ReconcileState).mode).toBe("full");

    const { sink, dispatched } = recordingSink(setup.live.swapIndexer);
    const rec2 = makeReconciler(setup.env, setup.chain.client, setup.live.decoder, sink, {
      swapRetentionHours: 144,
      now: () => nowMs,
      chunkBlocks: 500,
    });
    rec2.arm();
    expect(await rec2.runOnce()).toBe("full-done");
    expect(dispatched.every((id) => Number(id.split("-")[0]) >= LOW_72)).toBe(true);
    expect(rec2.status().deferredBlocks).toBe(LOW_72 - LOW_144);
    dispatched.length = 0;
    expect(await rec2.runOnce()).toBe("trailing-done");
    expect(dispatched).toEqual(ids(setup.book.filter((l) => l.blockNumber >= LOW_144 && l.blockNumber < LOW_72)));
    const inWindow = setup.book.filter((l) => l.blockNumber >= LOW_144).length;
    expect(rollupTotals(setup.env)).toMatchObject({ swaps: inWindow, archive: inWindow, hourlyTx: inWindow });
  });

  it("a temporarily lower retention does not forget a late pool's swaps below its low", async () => {
    const setup = await neverIngested(POOL_Q, TOKEN_Q, 2_000, 7_896, false);
    // At 144h the unknown pool is ledgered over its whole span.
    expect((await pass(setup, 144)).dispatched).toEqual([]);
    const st = JSON.parse((await setup.env.repos.meta.get(META_V4_SWAP_RECONCILE))!) as ReconcileState;
    expect(st.dirty[POOL_Q]).toEqual([2_000, setup.book[setup.book.length - 1].blockNumber]);

    // The pool registers; one pass runs under a shorter retention.
    await setup.live.poolIndexer.handleEvent({ ...setup.live.decoder.decode(setup.init)!, ts: T0 + 100 * 60 });
    const short = await pass(setup, 72);
    expect(short.dispatched).toEqual(ids(setup.book.filter((l) => l.blockNumber >= LOW_72)));

    // Retention goes back up: the part below the short window is refilled after all.
    const back = await pass(setup, 144);
    expect(back.dispatched).toEqual(ids(setup.book.filter((l) => l.blockNumber < LOW_72)));
    expect((await pass(setup, 144)).dispatched).toEqual([]);
    expect(rollupTotals(setup.env)).toMatchObject({
      swaps: setup.book.length,
      archive: setup.book.length,
      hourlyTx: setup.book.length,
    });
  });

  it("a deferred gap range trimmed by a temporarily lower retention is checked once the window returns", async () => {
    const setup = await neverIngested(POOL_P, TOKEN, 1_000, 7_900, true);
    const owed = (l: Log) => l.blockNumber >= 3_000 && l.blockNumber <= 3_499;
    await setup.env.repos.ingestGaps.record({ fromBlock: 3_000, toBlock: 3_499, createdTs: 1 });
    const first = await pass(setup, 144);
    expect(first.dispatched).toEqual(ids(setup.book.filter((l) => l.blockNumber >= LOW_144 && !owed(l))));

    expect((await pass(setup, 72)).dispatched).toEqual([]);
    await setup.env.repos.ingestGaps.delete(3_000, 3_499); // GapReplayer drained it

    expect((await pass(setup, 144)).dispatched).toEqual(ids(setup.book.filter(owed)));
    const inWindow = setup.book.filter((l) => l.blockNumber >= LOW_144).length;
    expect(rollupTotals(setup.env)).toMatchObject({ swaps: inWindow, hourlyTx: inWindow });
  });

  it("blocks the moving bound skipped inside a pass are re-checked when a later retention exposes them", async () => {
    // The (c) moving-bound shape: wall clock advances inside every sweep
    // getLogs and stalls ten hours on the third, so the bound overtakes the
    // cursor and swaps between the pass-start low and the moved bound are
    // skipped (chunk-start clamp and per-swap ts guard).
    let clock = nowMs;
    const env = makeEnv();
    await seedTokens(env);
    const book = swapBook(POOL_P, 6_000, 8_000, 5);
    const chain = fakeChain({ logs: [initializeLog(POOL_P, TOKEN, 100), ...book], head: () => 10_000, tsOf });
    const live = pipeline(env, chain.client);
    await live.poller.ingestRange(100, 100);
    await setWatermark(env, 10_000);
    let calls = 0;
    const inner = chain.client.getLogs;
    chain.client.getLogs = async (f) => {
      calls++;
      clock += (calls === 3 ? 10 : 1.5) * 3600_000;
      return inner(f);
    };
    const first = recordingSink(live.swapIndexer);
    const rec1 = makeReconciler(env, chain.client, live.decoder, first.sink, {
      swapRetentionHours: 72,
      now: () => clock,
      chunkBlocks: 200,
    });
    rec1.arm();
    await rec1.runOnce();
    expect(rec1.status().totals.belowRetention).toBeGreaterThan(0);
    const skipped = book.length - first.dispatched.length;
    expect(skipped).toBeGreaterThan(0);

    // A later process at a far longer retention: everything is in its window.
    chain.client.getLogs = inner;
    const second = recordingSink(live.swapIndexer);
    const rec2 = makeReconciler(env, chain.client, live.decoder, second.sink, {
      swapRetentionHours: 720,
      now: () => clock,
      chunkBlocks: 200,
    });
    rec2.arm();
    expect(await rec2.runOnce()).toBe("trailing-done");
    expect(second.dispatched).toHaveLength(skipped);
    expect(rollupTotals(env)).toMatchObject({ swaps: book.length, archive: book.length, hourlyTx: book.length });
  });

  /**
   * Ten minutes pass inside every sweep getLogs while the chunk-start low
   * stays hour-cached: the per-swap ts guard (live clock) skips the swaps at
   * the bottom of the first chunk, ABOVE the low the sweep read.
   */
  async function perSwapGuardSkips() {
    const clock = { ms: nowMs };
    const env = makeEnv();
    await seedTokens(env);
    const book = swapBook(POOL_P, 6_000, 8_000, 5);
    const chain = fakeChain({ logs: [initializeLog(POOL_P, TOKEN, 100), ...book], head: () => 10_000, tsOf });
    const live = pipeline(env, chain.client);
    await live.poller.ingestRange(100, 100);
    await setWatermark(env, 10_000);
    const sweeps = { calls: 0 };
    const inner = chain.client.getLogs;
    chain.client.getLogs = async (f) => {
      sweeps.calls++;
      clock.ms += 10 * 60_000;
      return inner(f);
    };
    const first = recordingSink(live.swapIndexer);
    const rec = makeReconciler(env, chain.client, live.decoder, first.sink, {
      swapRetentionHours: 72,
      now: () => clock.ms,
      chunkBlocks: 500,
    });
    rec.arm();
    expect(await rec.runOnce()).toBe("full-done");
    expect(rec.status().totals.belowRetention).toBeGreaterThan(0);
    const skipped = book.filter((l) => l.blockNumber >= LOW_72 && !first.dispatched.includes(`${l.blockNumber}-${l.index}`));
    expect(skipped.length).toBe(rec.status().totals.belowRetention);
    expect(skipped.every((l) => l.blockNumber >= LOW_72)).toBe(true);
    return { env, chain, live, book, rec, clock, sweeps, skipped, restore: () => (chain.client.getLogs = inner) };
  }

  it("swaps the per-swap guard skipped above the swept low are re-checked when the next process's window is longer", async () => {
    const s = await perSwapGuardSkips();
    s.restore();
    const later = recordingSink(s.live.swapIndexer);
    const rec2 = makeReconciler(s.env, s.chain.client, s.live.decoder, later.sink, {
      swapRetentionHours: 144,
      now: () => s.clock.ms,
      chunkBlocks: 500,
    });
    rec2.arm();
    expect(await rec2.runOnce()).toBe("trailing-done");
    expect(later.dispatched).toEqual(expect.arrayContaining(ids(s.skipped)));
    expect(rollupTotals(s.env)).toMatchObject({ swaps: s.book.length, archive: s.book.length, hourlyTx: s.book.length });
  });

  it("the next pass of the same process does not re-queue what the per-swap guard skipped", async () => {
    // The floor now sits above the hour-cached low; the next pass must compare
    // against a FRESH low, or it re-queues that band (up to an hour of blocks)
    // on every pass.
    const s = await perSwapGuardSkips();
    s.sweeps.calls = 0;
    expect(await s.rec.runOnce()).toBe("trailing-done");
    expect(s.sweeps.calls).toBe(0);
    expect(s.rec.status().deferredBlocks).toBe(0);
  });

  it("blocks the chunk-start clamp skipped after a long gate hold are re-checked under a longer retention", async () => {
    // The bound overtakes the cursor while the gate holds BETWEEN chunks (ten
    // hours on the third gate read); the clock is still while chunks dispatch,
    // so the per-swap guard never fires and only the clamp skips blocks.
    let clock = nowMs;
    const env = makeEnv();
    await seedTokens(env);
    const book = swapBook(POOL_P, 6_000, 8_000, 5);
    const chain = fakeChain({ logs: [initializeLog(POOL_P, TOKEN, 100), ...book], head: () => 10_000, tsOf });
    const live = pipeline(env, chain.client);
    await live.poller.ingestRange(100, 100);
    await setWatermark(env, 10_000);
    let gateReads = 0;
    chain.client.getBlockNumber = async () => {
      if (++gateReads === 3) clock += 10 * 3600_000;
      return 10_000;
    };
    const first = recordingSink(live.swapIndexer);
    const rec1 = makeReconciler(env, chain.client, live.decoder, first.sink, {
      swapRetentionHours: 72,
      now: () => clock,
      chunkBlocks: 200,
    });
    rec1.arm();
    expect(await rec1.runOnce()).toBe("full-done");
    expect(rec1.status().totals.belowRetention).toBe(0);
    const movedLow = LOW_72 + 10 * 60;
    const skippedBand = book.filter((l) => l.blockNumber >= LOW_72 + 400 && l.blockNumber < movedLow);
    expect(skippedBand.length).toBeGreaterThan(0);
    expect(first.dispatched.some((id) => skippedBand.some((l) => id === `${l.blockNumber}-${l.index}`))).toBe(false);

    const second = recordingSink(live.swapIndexer);
    const rec2 = makeReconciler(env, chain.client, live.decoder, second.sink, {
      swapRetentionHours: 720,
      now: () => clock,
      chunkBlocks: 200,
    });
    rec2.arm();
    expect(await rec2.runOnce()).toBe("trailing-done");
    expect(second.dispatched).toEqual(expect.arrayContaining(ids(skippedBand)));
    expect(rollupTotals(env)).toMatchObject({ swaps: book.length, archive: book.length, hourlyTx: book.length });
  });

  it("a checkpoint written without a coverage floor vouches for nothing below its frontier", async () => {
    const setup = await neverIngested(POOL_P, TOKEN, 1_000, 7_900, true);
    await pass(setup, 72);
    const st = JSON.parse((await setup.env.repos.meta.get(META_V4_SWAP_RECONCILE))!) as Partial<ReconcileState>;
    expect(st.mode).toBe("trailing");
    delete st.coveredFrom;
    await setup.env.repos.meta.set(META_V4_SWAP_RECONCILE, JSON.stringify(st));
    // Rows missing from the checked range are found again (here: archive wiped).
    setup.env.db.db.prepare("DELETE FROM swap_archive WHERE block < 6500").run();
    const again = await pass(setup, 72);
    expect(again.outcome).toBe("trailing-done");
    expect(again.dispatched).toEqual(
      ids(setup.book.filter((l) => l.blockNumber >= LOW_72 && l.blockNumber < 6_500)),
    );
  });

  it("an unchanged retention never re-queues blocks it already covered", async () => {
    const setup = await neverIngested(POOL_P, TOKEN, 1_000, 7_900, true);
    await pass(setup, 72);
    setup.chain.getLogsCalls.length = 0;
    const again = await pass(setup, 72);
    expect(again.outcome).toBe("trailing-done");
    expect(again.dispatched).toEqual([]);
    expect(setup.chain.getLogsCalls.filter((f) => f.address !== undefined)).toEqual([]);
  });
});

describe("V4SwapReconciler — refills are valued at trade time", () => {
  const W = 2n ** 60n; // 1 WETH in the stub's scale
  const K = 4n * 2n ** 60n;
  const T = TRADERS[0];
  const amtLog = (poolId: string, block: number, index: number, a0: bigint, a1: bigint) =>
    rawLog(
      block,
      index,
      iface.encodeEventLog(iface.getEvent("Swap")!, [poolId, T, a0, a1, Q96, 10n ** 21n, 0, 3000]),
    );

  /** Reference-pool trades at the live rate around the trades (swaps.price = WETH per stable). */
  async function seedReference(env: ReturnType<typeof makeEnv>, fromBlock: number, toBlock: number, ethUsd: number) {
    const rows: Swap[] = [];
    for (let b = fromBlock; b <= toBlock; b += 10) {
      rows.push({
        id: `${b}-77`,
        pair: REF_POOL,
        block: b,
        ts: T0 + b,
        txHash: `0xref${b}`,
        logIndex: 77,
        sender: T,
        recipient: "",
        amount0In: "1",
        amount1In: "0",
        amount0Out: "0",
        amount1Out: "1",
        price: 1 / ethUsd,
        priceUsd: 1,
        amountNative: 1,
        amountUsd: ethUsd,
      });
    }
    await env.repos.swaps.insertMany(rows);
  }

  /**
   * T buys K tokens for 1 WETH on Q (known, ingested live at the live rate),
   * then sells the same K for 1 WETH on P, whose Initialize sat in a gap:
   * flat in WETH, so a correct valuation realizes exactly 0.
   */
  async function run(opts: { rateAtRefill: number; reference: boolean }) {
    const env = makeEnv();
    await seedTokens(env);
    const initQ = initializeLog(POOL_Q, TOKEN, 900);
    const initP = initializeLog(POOL_P, TOKEN, 1000);
    const buyQ = amtLog(POOL_Q, 1001, 1, -W, K);
    const sellP = amtLog(POOL_P, 1050, 1, W, -K);
    const chain = fakeChain({ logs: [initQ, initP, buyQ, sellP], head: () => watermarkFor(1100) });
    const live = pipeline(env, chain.client);
    await live.poller.ingestRange(900, 900);
    await live.poller.ingestRange(1001, 1100); // the sell on P is dropped (pool unknown)
    await live.poller.ingestRange(1000, 1000); // gap replay registers P
    if (opts.reference) await seedReference(env, 900, 1100, LIVE_ETH_USD);
    await setWatermark(env, watermarkFor(1100));

    liveEthUsd = opts.rateAtRefill; // days later, when the reconciler runs
    const rates = new HistoricalNativeUsd({ referencePool: async () => REF_POOL, swaps: env.repos.swaps });
    const rec = makeReconciler(env, chain.client, live.decoder, recordingSink(live.swapIndexer).sink, { rates });
    rec.arm();
    expect(await rec.runOnce()).toBe("full-done");
    const q = (sql: string, ...args: unknown[]) => env.db.db.prepare(sql).get(...args) as Row;
    return {
      pnl: q("SELECT realized_pnl, stale, trade_count, priced_trade_count FROM trader_pnl WHERE trader = ?", T),
      archive: q("SELECT amount_usd, price_usd, amount_native FROM swap_archive WHERE block = 1050"),
      swap: q("SELECT amount_usd, price_usd FROM swaps WHERE block = 1050"),
      usdCandles: q("SELECT COUNT(*) AS n FROM candles WHERE pair = ?", POOL_P.slice(0, 42)),
      totals: rec.status().totals,
    };
  }

  it("a refill after ETH/USD moved keeps the trade-time rate: no invented PnL, archive (reseed input) included", async () => {
    const same = await run({ rateAtRefill: LIVE_ETH_USD, reference: true });
    const moved = await run({ rateAtRefill: 2560, reference: true });
    expect(same.pnl).toMatchObject({ realized_pnl: 0, stale: 0, trade_count: 2, priced_trade_count: 2 });
    expect(moved.pnl).toEqual(same.pnl);
    expect(moved.archive).toEqual(same.archive);
    expect(moved.archive).toMatchObject({ amount_usd: LIVE_ETH_USD, amount_native: 1 });
    expect(moved.totals).toMatchObject({ refilled: 1, refilledUnpriced: 0 });
  });

  it("with no trade-time reference rate the refill is written unpriced: counted, never scored, kept out of USD candles", async () => {
    const out = await run({ rateAtRefill: 2560, reference: false });
    expect(out.swap).toEqual({ amount_usd: null, price_usd: null });
    expect(out.archive).toMatchObject({ amount_usd: null, price_usd: null, amount_native: 1 });
    expect(out.pnl).toMatchObject({ realized_pnl: 0, stale: 0, trade_count: 2, priced_trade_count: 1 });
    expect(out.usdCandles).toMatchObject({ n: 0 });
    expect(out.totals).toMatchObject({ refilled: 1, refilledUnpriced: 1 });
  });
});

describe("V4SwapReconciler — the live tail wins inside a chunk", () => {
  it("re-checks the DEX lag gate before every flush, not once per chunk", async () => {
    // One sweep chunk holding 2,500 refills = three SwapIndexer flushes.
    const book = swapBook(POOL_P, 1001, 3000, 1);
    expect(book.length).toBeGreaterThan(2_000);
    const { env, chain, live } = await droppedThenRegistered(book, 1000, 1001, 3000);
    const watermark = watermarkFor(3000);
    let head = watermark;
    let headReads = 0;
    chain.client.getBlockNumber = async () => {
      headReads++;
      return head;
    };
    const { sink, dispatched } = recordingSink(live.swapIndexer);
    let flushes = 0;
    const gatedSink: IV4SwapSink = {
      ...sink,
      flush: async () => {
        await sink.flush();
        // The tail falls 5,000 behind right after the first committed batch.
        if (++flushes === 1) head = watermark + 5_000;
      },
    };
    const rec = makeReconciler(env, chain.client, live.decoder, gatedSink, { chunkBlocks: 2_000 });
    rec.arm();

    const run = rec.runOnce();
    await new Promise((r) => setTimeout(r, 80));
    expect(flushes).toBe(1);
    expect(dispatched).toHaveLength(1_000);
    expect(headReads).toBeGreaterThan(1);

    head = watermark;
    expect(await run).toBe("full-done");
    expect(dispatched).toHaveLength(book.length);
    expect(await env.repos.swaps.count()).toBe(book.length);
  });

  it("a stop while the gate holds mid-chunk leaves the chunk unmarked, so a restart resumes it", async () => {
    const book = swapBook(POOL_P, 1001, 3000, 1);
    const { env, chain, live } = await droppedThenRegistered(book, 1000, 1001, 3000);
    const watermark = watermarkFor(3000);
    let head = watermark;
    chain.client.getBlockNumber = async () => head;
    const handle: { rec?: V4SwapReconciler } = {};
    const { sink } = recordingSink(live.swapIndexer);
    const stopping: IV4SwapSink = {
      ...sink,
      flush: async () => {
        await sink.flush();
        head = watermark + 5_000;
        setTimeout(() => void handle.rec?.stop(), 20);
      },
    };
    const rec = makeReconciler(env, chain.client, live.decoder, stopping, { chunkBlocks: 2_000 });
    handle.rec = rec;
    rec.arm();
    expect(await rec.runOnce()).toBe("stopped");
    const st = JSON.parse((await env.repos.meta.get(META_V4_SWAP_RECONCILE))!) as ReconcileState;
    expect(st.frontier).toBe(0); // the window's low: the interrupted first chunk is not marked
    expect(await env.repos.swaps.count()).toBe(1_000);

    head = watermark;
    const again = recordingSink(live.swapIndexer);
    const rec2 = makeReconciler(env, chain.client, live.decoder, again.sink, { chunkBlocks: 2_000 });
    rec2.arm();
    expect(await rec2.runOnce()).toBe("full-done");
    expect(again.dispatched).toHaveLength(book.length - 1_000);
    expect(await env.repos.swaps.count()).toBe(book.length);
  });
});
