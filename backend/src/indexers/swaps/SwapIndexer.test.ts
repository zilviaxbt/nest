import { describe, expect, it } from "vitest";

import type { ArchivedSwap, IRepositories } from "../../interfaces";
import type { DecodedEvent, Pair, Swap } from "../../types";
import { SwapIndexer } from "./SwapIndexer";

/**
 * Minimal IRepositories over the given parts. `transaction` hands the SAME set
 * back as the tx-bound repos (the P1 flush runs everything through it) — the
 * per-part fakes therefore see exactly the calls the real tx-bound repos would.
 */
function txRepos(parts: { swaps?: unknown; pairs?: unknown; swapArchive?: unknown }): IRepositories {
  const repos = {
    ...parts,
    transaction: async <T>(fn: (tx: IRepositories) => Promise<T>): Promise<T> =>
      fn(repos as unknown as IRepositories),
  };
  return repos as unknown as IRepositories;
}

/**
 * Regression cover for the archived swap `side`.
 *
 * It was computed as `amount0Out > 0 || amount1Out > 0 ? "buy" : "sell"`, which is
 * true for every executed swap, so `swap_archive.side` was permanently "buy" and
 * GET /api/wallets/:address/trades mislabelled essentially every sell. Nothing
 * tested it, so the constant value went unnoticed.
 *
 * `side` is relative to the pair's base token -- the non-wrapped-native side --
 * and a swap is a buy when the base token LEAVES the pool. These cases pin all
 * four combinations of {V2, V3} x {base is token0, base is token1} x {buy, sell},
 * because the two axes that were wrong are pair orientation and sign handling.
 */

const BASE = "0xbbbb000000000000000000000000000000000000";
const WNATIVE = "0xwwww000000000000000000000000000000000000".toLowerCase();
const POOL = "0xpool000000000000000000000000000000000000".toLowerCase();
const TRADER = "0xtttt000000000000000000000000000000000000";

function pair(token0: string, token1: string): Pair {
  return {
    address: POOL,
    token0,
    token1,
    factory: "0xfac0000000000000000000000000000000000000",
    createdBlock: 1,
    reserve0: "0",
    reserve1: "0",
    version: "v2",
    sqrtPriceX96: null,
    feeTier: 3000,
    lastBlock: 1,
    lastTs: 1_700_000_000,
  };
}

/**
 * Builds a SwapIndexer over fakes and returns the rows it hands the archive.
 * Only the archive repository is inspected; the rollups just have to be callable.
 */
async function archive(opts: {
  token0: string;
  token1: string;
  event: DecodedEvent;
  wrappedNative?: string;
}): Promise<ArchivedSwap[]> {
  const written: ArchivedSwap[] = [];
  const noop = async () => {};
  const indexer = new SwapIndexer(
    { ensure: async () => pair(opts.token0, opts.token1) } as never,
    {
      valueSwap: async () => ({
        price: 1,
        priceUsd: 1,
        amountNative: 1,
        amountUsd: 1,
      }),
    } as never,
    txRepos({
      // The swaps repo must report which ids were genuinely new — the flush
      // feeds rollups/archive only those; a void fake would silence the batch.
      swaps: { insertMany: async (rows: Swap[]) => rows.map((r) => r.id) },
      pairs: { updateSqrtPrice: noop },
      swapArchive: {
        insertMany: async (rows: ArchivedSwap[]) => {
          written.push(...rows);
        },
      },
    }),
    { applyMany: noop } as never,
    { applyMany: noop } as never,
    { applyMany: noop } as never,
    undefined,
    { child: () => ({ info: noop, warn: noop, error: noop, debug: noop }) } as never,
    opts.wrappedNative ?? WNATIVE,
  );

  await indexer.handleEvent(opts.event);
  await indexer.flush();
  return written;
}

/** Starts an indexer built over the same fakes, to exercise the start-up guard. */
function startable(wrappedNative: string): Promise<void> {
  const noop = async () => {};
  return new SwapIndexer(
    { ensure: async () => pair(BASE, WNATIVE) } as never,
    {} as never,
    txRepos({
      swaps: { insertMany: noop },
      pairs: { updateSqrtPrice: noop },
      swapArchive: { insertMany: noop },
    }),
    { applyMany: noop } as never,
    { applyMany: noop } as never,
    { applyMany: noop } as never,
    undefined,
    { child: () => ({ info: noop, warn: noop, error: noop, debug: noop }) } as never,
    wrappedNative,
  ).start();
}

/** A V2 Swap log. V2 reports gross in/out legs per token. */
function v2(amounts: {
  amount0In: bigint;
  amount1In: bigint;
  amount0Out: bigint;
  amount1Out: bigint;
}): DecodedEvent {
  return {
    abi: "UniswapV2Pair",
    contract: POOL,
    block: 100,
    ts: 1_700_000_000,
    txHash: "0xtx",
    logIndex: 0,
    args: { ...amounts, to: TRADER },
  } as unknown as DecodedEvent;
}

/**
 * A V3 Swap log. V3 reports one signed amount per token, from the POOL's
 * perspective: positive means the token came in, negative means it went out.
 */
function v3(amounts: { amount0: bigint; amount1: bigint }): DecodedEvent {
  return {
    abi: "UniswapV3Pool",
    contract: POOL,
    block: 100,
    ts: 1_700_000_000,
    txHash: "0xtx",
    logIndex: 0,
    args: { ...amounts, recipient: TRADER, sqrtPriceX96: 1n },
  } as unknown as DecodedEvent;
}

describe("SwapIndexer archived side", () => {
  it("marks base leaving the pool as a buy (V2, base = token0)", async () => {
    const rows = await archive({
      token0: BASE,
      token1: WNATIVE,
      event: v2({ amount0In: 0n, amount1In: 10n, amount0Out: 100n, amount1Out: 0n }),
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].side).toBe("buy");
  });

  it("marks base entering the pool as a sell (V2, base = token0)", async () => {
    const rows = await archive({
      token0: BASE,
      token1: WNATIVE,
      event: v2({ amount0In: 100n, amount1In: 0n, amount0Out: 0n, amount1Out: 10n }),
    });
    expect(rows[0].side).toBe("sell");
  });

  it("tracks the base token when the pair is the other way round (V2, base = token1)", async () => {
    const buy = await archive({
      token0: WNATIVE,
      token1: BASE,
      event: v2({ amount0In: 10n, amount1In: 0n, amount0Out: 0n, amount1Out: 100n }),
    });
    expect(buy[0].side).toBe("buy");

    const sell = await archive({
      token0: WNATIVE,
      token1: BASE,
      event: v2({ amount0In: 0n, amount1In: 100n, amount0Out: 10n, amount1Out: 0n }),
    });
    expect(sell[0].side).toBe("sell");
  });

  it("reads V3's signed amounts (base = token0)", async () => {
    // amount0 negative: token0 left the pool.
    const buy = await archive({
      token0: BASE,
      token1: WNATIVE,
      event: v3({ amount0: -100n, amount1: 10n }),
    });
    expect(buy[0].side).toBe("buy");

    const sell = await archive({
      token0: BASE,
      token1: WNATIVE,
      event: v3({ amount0: 100n, amount1: -10n }),
    });
    expect(sell[0].side).toBe("sell");
  });

  it("reads V3's signed amounts (base = token1)", async () => {
    const buy = await archive({
      token0: WNATIVE,
      token1: BASE,
      event: v3({ amount0: 10n, amount1: -100n }),
    });
    expect(buy[0].side).toBe("buy");

    const sell = await archive({
      token0: WNATIVE,
      token1: BASE,
      event: v3({ amount0: -10n, amount1: 100n }),
    });
    expect(sell[0].side).toBe("sell");
  });

  it("does not report every swap as a buy", async () => {
    // The regression itself: the old expression was true for both of these,
    // because every executed swap has a positive output leg somewhere.
    const sides = [
      (await archive({
        token0: BASE,
        token1: WNATIVE,
        event: v2({ amount0In: 100n, amount1In: 0n, amount0Out: 0n, amount1Out: 10n }),
      }))[0].side,
      (await archive({
        token0: BASE,
        token1: WNATIVE,
        event: v2({ amount0In: 0n, amount1In: 10n, amount0Out: 100n, amount1Out: 0n }),
      }))[0].side,
    ];
    expect(sides).toEqual(["sell", "buy"]);
  });

  it("falls back to base = token0 when no wrapped native is configured", async () => {
    const rows = await archive({
      token0: BASE,
      token1: WNATIVE,
      event: v2({ amount0In: 100n, amount1In: 0n, amount0Out: 0n, amount1Out: 10n }),
      wrappedNative: "",
    });
    expect(rows[0].side).toBe("sell");
  });

  /**
   * The fallback above is only correct when the base really is token0. On a pool
   * holding the wrapped native AS token0 it inverts every side, and it does so
   * silently — the rows are well-formed and merely wrong. That is not theoretical:
   * a ~6 minute window with the address unset wrote 1,007 inverted rows before
   * anyone noticed. So `start()` refuses rather than warns, and the address is
   * now required in config/env.ts too.
   */
  it("refuses to start without a wrapped native rather than writing inverted sides", async () => {
    await expect(startable("")).rejects.toThrow(/WRAPPED_NATIVE_ADDRESS/);
  });

  it("starts once a wrapped native is configured", async () => {
    await expect(startable(WNATIVE)).resolves.toBeUndefined();
  });
});

/**
 * Regression cover for the coalesced V3 sqrtPrice flush.
 *
 * The per-event path ran one updateSqrtPrice per V3 Swap, dispatched at
 * concurrency 16 in COMPLETION order — and the repository guard
 * (`block >= last_block`) admits same-block ties, so a hot pool's persisted
 * spot price could end on a mid-block value. These cases pin the fix: latest
 * (block, logIndex) wins regardless of arrival order, one UPDATE per pool at
 * flush, and V2 swaps never touch sqrtPrice.
 */
describe("SwapIndexer V3 sqrtPrice coalescing", () => {
  interface SqrtWrite {
    address: string;
    sqrtPriceX96: string;
    block: number;
    ts: number;
  }

  /** Indexer whose pair repo captures sqrtPrice writes; pairs echo the contract. */
  function sqrtHarness() {
    const writes: SqrtWrite[] = [];
    const noop = async () => {};
    const indexer = new SwapIndexer(
      {
        ensure: async (address: string) => ({ ...pair(BASE, WNATIVE), address }),
      } as never,
      {
        valueSwap: async () => ({ price: 1, priceUsd: 1, amountNative: 1, amountUsd: 1 }),
      } as never,
      txRepos({
        swaps: { insertMany: async (rows: Swap[]) => rows.map((r) => r.id) },
        pairs: {
          updateSqrtPrice: async (address: string, sqrtPriceX96: string, block: number, ts: number) => {
            writes.push({ address, sqrtPriceX96, block, ts });
          },
        },
        swapArchive: { insertMany: noop },
      }),
      { applyMany: noop } as never,
      { applyMany: noop } as never,
      { applyMany: noop } as never,
      undefined,
      { child: () => ({ info: noop, warn: noop, error: noop, debug: noop }) } as never,
      WNATIVE,
    );
    return { writes, indexer };
  }

  /** A V3 Swap at a specific chain position carrying a specific spot price. */
  function v3At(contract: string, block: number, logIndex: number, sqrtPriceX96: bigint): DecodedEvent {
    return {
      abi: "UniswapV3Pool",
      contract,
      block,
      ts: 1_700_000_000 + block,
      txHash: "0xtx",
      logIndex,
      args: { amount0: -100n, amount1: 10n, recipient: TRADER, sqrtPriceX96 },
    } as unknown as DecodedEvent;
  }

  const POOL_B = "0xp00lb00000000000000000000000000000000000";

  it("folds same-pool swaps into one UPDATE carrying the chain-latest price", async () => {
    const { writes, indexer } = sqrtHarness();
    // Completion order: chain-last first, same-block tie-break, chain-first last.
    await indexer.handleEvent(v3At(POOL, 102, 7, 555n));
    await indexer.handleEvent(v3At(POOL, 102, 0, 999n));
    await indexer.handleEvent(v3At(POOL, 101, 3, 333n));
    await indexer.flush();

    expect(writes).toHaveLength(1);
    // Block 102 logIndex 7 — chain-latest, even though it ARRIVED first.
    expect(writes[0]).toEqual({
      address: POOL,
      sqrtPriceX96: "555",
      block: 102,
      ts: 1_700_000_000 + 102,
    });
  });

  it("writes each touched pool once, with its own latest price", async () => {
    const { writes, indexer } = sqrtHarness();
    await indexer.handleEvent(v3At(POOL_B, 100, 1, 111n));
    await indexer.handleEvent(v3At(POOL, 101, 0, 222n));
    await indexer.handleEvent(v3At(POOL_B, 101, 5, 444n));
    await indexer.flush();

    expect(writes).toHaveLength(2);
    const byPool = new Map(writes.map((w) => [w.address, w.sqrtPriceX96]));
    expect(byPool.get(POOL)).toBe("222");
    expect(byPool.get(POOL_B)).toBe("444");
  });

  it("clears the buffer on flush so a later empty flush writes nothing", async () => {
    const { writes, indexer } = sqrtHarness();
    await indexer.handleEvent(v3At(POOL, 100, 0, 111n));
    await indexer.flush();
    await indexer.flush();
    expect(writes).toHaveLength(1);
  });

  it("never touches sqrtPrice for V2 swaps", async () => {
    const { writes, indexer } = sqrtHarness();
    await indexer.handleEvent(v2({ amount0In: 100n, amount1In: 0n, amount0Out: 0n, amount1Out: 10n }));
    await indexer.flush();
    expect(writes).toHaveLength(0);
  });
});

/**
 * The double-count guard behind lossless skip-ahead replay.
 *
 * GapReplayer drains skipped ranges through the SAME pipeline as live blocks,
 * and a replayed range can partially overlap already-ingested data (the crash
 * paths re-record overlapping ranges on purpose). Raw swaps dedupe on their PK
 * — but the candle/hourly/trader rollups are additive upserts with no memory
 * of which swaps they folded in, so feeding them a swap that already exists
 * would double-count its volume forever. The flush must therefore feed the
 * rollups (and the archive/metrics) ONLY the rows insertMany reported as
 * genuinely new.
 */
describe("SwapIndexer flush double-count guard", () => {
  function dedupHarness(existingIds: string[]) {
    const existing = new Set(existingIds);
    const candleBatches: Swap[][] = [];
    const volumeBatches: Swap[][] = [];
    const traderBatches: Swap[][] = [];
    const archived: ArchivedSwap[] = [];
    const ingestedCounts: number[] = [];
    const noop = async () => {};
    const indexer = new SwapIndexer(
      { ensure: async () => pair(BASE, WNATIVE) } as never,
      {
        valueSwap: async () => ({ price: 1, priceUsd: 1, amountNative: 1, amountUsd: 1 }),
      } as never,
      txRepos({
        swaps: {
          // Honors the real contract: only ids the PK did not already hold come
          // back, and a re-sent id is silently dropped (INSERT OR IGNORE /
          // ON CONFLICT DO NOTHING).
          insertMany: async (rows: Swap[]) => {
            const fresh = rows.filter((r) => !existing.has(r.id));
            for (const r of fresh) existing.add(r.id);
            return fresh.map((r) => r.id);
          },
        },
        pairs: { updateSqrtPrice: noop },
        swapArchive: { insertMany: async (rows: ArchivedSwap[]) => void archived.push(...rows) },
      }),
      { applyMany: async (b: Swap[]) => void candleBatches.push(b) } as never,
      { applyMany: async (b: Swap[]) => void volumeBatches.push(b) } as never,
      { applyMany: async (b: Swap[]) => void traderBatches.push(b) } as never,
      { recordSwapsIngested: (n: number) => void ingestedCounts.push(n) } as never,
      { child: () => ({ info: noop, warn: noop, error: noop, debug: noop }) } as never,
      WNATIVE,
    );
    return { indexer, candleBatches, volumeBatches, traderBatches, archived, ingestedCounts };
  }

  /** A V2 buy at a distinct log position (id is `${block}-${logIndex}`). */
  function buyAt(block: number, logIndex: number): DecodedEvent {
    return {
      abi: "UniswapV2Pair",
      contract: POOL,
      block,
      ts: 1_700_000_000,
      txHash: "0xtx",
      logIndex,
      args: { amount0In: 0n, amount1In: 10n, amount0Out: 100n, amount1Out: 0n, to: TRADER },
    } as unknown as DecodedEvent;
  }

  it("feeds rollups, archive and metrics only the genuinely-new swaps", async () => {
    const h = dedupHarness(["100-0"]); // this swap was ingested live already
    await h.indexer.handleEvent(buyAt(100, 0)); // replayed duplicate
    await h.indexer.handleEvent(buyAt(100, 1)); // genuinely new
    await h.indexer.flush();

    for (const batches of [h.candleBatches, h.volumeBatches, h.traderBatches]) {
      expect(batches).toHaveLength(1);
      expect(batches[0].map((s) => s.id)).toEqual(["100-1"]);
    }
    expect(h.archived.map((a) => a.logIndex)).toEqual([1]);
    expect(h.ingestedCounts).toEqual([1]);
  });

  it("applies zero rollups when every swap in the replayed batch already exists", async () => {
    const h = dedupHarness(["100-0", "100-1"]);
    await h.indexer.handleEvent(buyAt(100, 0));
    await h.indexer.handleEvent(buyAt(100, 1));
    await h.indexer.flush();

    expect(h.candleBatches).toHaveLength(0);
    expect(h.volumeBatches).toHaveLength(0);
    expect(h.traderBatches).toHaveLength(0);
    expect(h.archived).toHaveLength(0);
    expect(h.ingestedCounts).toEqual([]);
  });

  it("feeds everything through when nothing existed before (the live-tail norm)", async () => {
    const h = dedupHarness([]);
    await h.indexer.handleEvent(buyAt(100, 0));
    await h.indexer.handleEvent(buyAt(100, 1));
    await h.indexer.flush();

    expect(h.candleBatches[0].map((s) => s.id)).toEqual(["100-0", "100-1"]);
    expect(h.ingestedCounts).toEqual([2]);
  });
});

/**
 * Flush failure must retain the buffer, not drop it.
 *
 * The old flush cleared `pending` BEFORE the insert, so a failed insert threw
 * the whole batch away while the poller's watermark (written only after a
 * successful flush) moved past those blocks on the next healthy window — the
 * swaps were gone for good, silently. These pin the fix: a failed flush
 * restores the batch, a retry lands it exactly once, and a batch that is both
 * restored AND re-dispatched (the poller retries the whole window) still feeds
 * the additive rollups exactly once.
 */
describe("SwapIndexer flush failure retention", () => {
  function failingHarness(failures: number) {
    let remainingFailures = failures;
    const inserted: string[][] = [];
    const traderBatches: Swap[][] = [];
    const noop = async () => {};
    const indexer = new SwapIndexer(
      { ensure: async () => pair(BASE, WNATIVE) } as never,
      {
        valueSwap: async () => ({ price: 1, priceUsd: 1, amountNative: 1, amountUsd: 1 }),
      } as never,
      txRepos({
        swaps: {
          insertMany: async (rows: Swap[]) => {
            if (remainingFailures > 0) {
              remainingFailures--;
              throw new Error("connection reset");
            }
            inserted.push(rows.map((r) => r.id));
            return rows.map((r) => r.id);
          },
        },
        pairs: { updateSqrtPrice: noop },
        swapArchive: { insertMany: async () => [] },
      }),
      { applyMany: noop } as never,
      { applyMany: noop } as never,
      { applyMany: async (b: Swap[]) => void traderBatches.push(b) } as never,
      undefined,
      { child: () => ({ info: noop, warn: noop, error: noop, debug: noop }) } as never,
      WNATIVE,
    );
    return { indexer, inserted, traderBatches };
  }

  /** A V2 buy at a distinct log position (id is `${block}-${logIndex}`). */
  function buyAt(block: number, logIndex: number): DecodedEvent {
    return {
      abi: "UniswapV2Pair",
      contract: POOL,
      block,
      ts: 1_700_000_000,
      txHash: "0xtx",
      logIndex,
      args: { amount0In: 0n, amount1In: 10n, amount0Out: 100n, amount1Out: 0n, to: TRADER },
    } as unknown as DecodedEvent;
  }

  it("rethrows on insert failure and keeps the batch for the retry", async () => {
    const h = failingHarness(1);
    await h.indexer.handleEvent(buyAt(100, 0));
    await h.indexer.handleEvent(buyAt(100, 1));

    await expect(h.indexer.flush()).rejects.toThrow("connection reset");
    // Nothing landed, nothing rolled up — and nothing was dropped: the retry
    // flushes the SAME batch successfully.
    expect(h.inserted).toEqual([]);
    expect(h.traderBatches).toEqual([]);

    await h.indexer.flush();
    expect(h.inserted).toEqual([["100-0", "100-1"]]);
    expect(h.traderBatches).toHaveLength(1);
    expect(h.traderBatches[0].map((s) => s.id)).toEqual(["100-0", "100-1"]);
  });

  it("collapses a restored batch that the poller ALSO re-dispatched — no rollup double-count", async () => {
    const h = failingHarness(1);
    await h.indexer.handleEvent(buyAt(100, 0));
    await expect(h.indexer.flush()).rejects.toThrow("connection reset");

    // The poller's retry re-processes the window, re-delivering the same swap
    // on top of the restored copy.
    await h.indexer.handleEvent(buyAt(100, 0));
    await h.indexer.flush();

    expect(h.inserted).toEqual([["100-0"]]);
    expect(h.traderBatches).toHaveLength(1);
    expect(h.traderBatches[0].map((s) => s.id)).toEqual(["100-0"]);
  });

  it("a flush that keeps failing keeps the batch through every retry", async () => {
    const h = failingHarness(2);
    await h.indexer.handleEvent(buyAt(100, 0));
    await expect(h.indexer.flush()).rejects.toThrow("connection reset");
    await expect(h.indexer.flush()).rejects.toThrow("connection reset");

    await h.indexer.flush();
    expect(h.inserted).toEqual([["100-0"]]);
  });
});

/**
 * The P1 single-transaction flush: insert + candle/volume/trader rollups +
 * archive commit as ONE unit. Before, each was its own transaction, so a crash
 * (or plain write failure) between them left a swap inserted but only partially
 * rolled up — an under-count nothing could see or repair. Now a rollup failure
 * rolls the insert back with it and the restored batch replays WHOLE.
 */
describe("SwapIndexer single-transaction flush", () => {
  /**
   * A transactional repo fake: writes land in staging buffers and only COMMIT
   * into the durable arrays when the transaction fn resolves — the same
   * visibility rules the real BEGIN/COMMIT/ROLLBACK repos give the flush.
   */
  function atomicHarness(opts: { failTraderTimes?: number } = {}) {
    let failTraderTimes = opts.failTraderTimes ?? 0;
    const committedSwaps: string[] = [];
    const committedArchive: ArchivedSwap[] = [];
    const committedTrader: string[][] = [];
    const events: string[] = [];
    const noop = async () => {};

    let stagedSwaps: string[] = [];
    let stagedArchive: ArchivedSwap[] = [];
    let stagedTrader: string[][] = [];

    const repos = {
      pairs: { updateSqrtPrice: noop },
      swaps: {
        // Real PK semantics against COMMITTED state only: a rolled-back insert
        // leaves no trace, so the retry reports the same ids as new again.
        insertMany: async (rows: Swap[]) => {
          const fresh = rows.filter(
            (r) => !committedSwaps.includes(r.id) && !stagedSwaps.includes(r.id),
          );
          stagedSwaps.push(...fresh.map((r) => r.id));
          events.push(`insert:${fresh.map((r) => r.id).join(",")}`);
          return fresh.map((r) => r.id);
        },
      },
      swapArchive: {
        insertMany: async (rows: ArchivedSwap[]) => {
          stagedArchive.push(...rows);
          return [];
        },
      },
      transaction: async <T>(fn: (tx: IRepositories) => Promise<T>): Promise<T> => {
        stagedSwaps = [];
        stagedArchive = [];
        stagedTrader = [];
        events.push("begin");
        try {
          const out = await fn(repos as unknown as IRepositories);
          committedSwaps.push(...stagedSwaps);
          committedArchive.push(...stagedArchive);
          committedTrader.push(...stagedTrader);
          events.push("commit");
          return out;
        } catch (err) {
          events.push("rollback");
          throw err;
        }
      },
    };

    const traderRollup = {
      applyMany: async (b: Swap[]) => {
        if (failTraderTimes > 0) {
          failTraderTimes--;
          throw new Error("rollup write failed");
        }
        stagedTrader.push(b.map((s) => s.id));
      },
    };

    const indexer = new SwapIndexer(
      { ensure: async () => pair(BASE, WNATIVE) } as never,
      {
        valueSwap: async () => ({ price: 1, priceUsd: 1, amountNative: 1, amountUsd: 1 }),
      } as never,
      repos as unknown as IRepositories,
      { applyMany: noop } as never,
      { applyMany: noop } as never,
      traderRollup as never,
      undefined,
      { child: () => ({ info: noop, warn: noop, error: noop, debug: noop }) } as never,
      WNATIVE,
    );
    return { indexer, committedSwaps, committedArchive, committedTrader, events };
  }

  /** A V2 buy at a distinct log position (id is `${block}-${logIndex}`). */
  function buyAt(block: number, logIndex: number): DecodedEvent {
    return {
      abi: "UniswapV2Pair",
      contract: POOL,
      block,
      ts: 1_700_000_000,
      txHash: "0xtx",
      logIndex,
      args: { amount0In: 0n, amount1In: 10n, amount0Out: 100n, amount1Out: 0n, to: TRADER },
    } as unknown as DecodedEvent;
  }

  it("a rollup failure rolls back the swap insert — no partial flush survives", async () => {
    const h = atomicHarness({ failTraderTimes: 1 });
    await h.indexer.handleEvent(buyAt(100, 0));
    await h.indexer.handleEvent(buyAt(100, 1));

    await expect(h.indexer.flush()).rejects.toThrow("rollup write failed");

    // The insert DID run inside the transaction — and none of it is visible:
    // the failed rollup took the swap rows down with it.
    expect(h.events).toContain("insert:100-0,100-1");
    expect(h.events).toContain("rollback");
    expect(h.events).not.toContain("commit");
    expect(h.committedSwaps).toEqual([]);
    expect(h.committedArchive).toEqual([]);
    expect(h.committedTrader).toEqual([]);
  });

  it("the retry after a rolled-back flush lands insert AND rollups exactly once", async () => {
    const h = atomicHarness({ failTraderTimes: 1 });
    await h.indexer.handleEvent(buyAt(100, 0));
    await expect(h.indexer.flush()).rejects.toThrow("rollup write failed");

    await h.indexer.flush();

    // Whole batch replayed — the rollback means the retry's insert reports the
    // id as new again, so the rollups see it exactly once overall.
    expect(h.committedSwaps).toEqual(["100-0"]);
    expect(h.committedTrader).toEqual([["100-0"]]);
    expect(h.events.filter((e) => e === "commit")).toHaveLength(1);
  });

  it("runs the whole flush in exactly one transaction on the happy path", async () => {
    const h = atomicHarness();
    await h.indexer.handleEvent(buyAt(100, 0));
    await h.indexer.handleEvent(buyAt(100, 1));
    await h.indexer.flush();

    expect(h.events).toEqual(["begin", "insert:100-0,100-1", "commit"]);
    expect(h.committedSwaps).toEqual(["100-0", "100-1"]);
    // The archive write rode the same transaction.
    expect(h.committedArchive.map((a) => a.logIndex)).toEqual([0, 1]);
  });

  it("serializes overlapping flushes so clamp-PnL rows cannot lose an update", async () => {
    // GapReplayer drains skipped ranges through LogPoller.ingestRange while
    // the live loop runs its own windows: two concurrent callers, one indexer.
    // The additive rollups survive that, but trader_pnl is a whole-row
    // read-modify-write — two open transactions read the same base row and the
    // second commit erases the first batch's PnL. Overlap must be impossible.
    let depth = 0;
    let maxDepth = 0;
    const noop = async () => {};
    const repos = {
      pairs: { updateSqrtPrice: noop },
      swaps: { insertMany: async (rows: Swap[]) => rows.map((r) => r.id) },
      swapArchive: { insertMany: noop },
      transaction: async <T>(fn: (tx: IRepositories) => Promise<T>): Promise<T> => {
        depth += 1;
        maxDepth = Math.max(maxDepth, depth);
        try {
          // Yield so a genuinely concurrent flush would be observed inside.
          await new Promise((r) => setTimeout(r, 5));
          return await fn(repos as unknown as IRepositories);
        } finally {
          depth -= 1;
        }
      },
    };
    const indexer = new SwapIndexer(
      { ensure: async () => pair(BASE, WNATIVE) } as never,
      {
        valueSwap: async () => ({ price: 1, priceUsd: 1, amountNative: 1, amountUsd: 1 }),
      } as never,
      repos as unknown as IRepositories,
      { applyMany: noop } as never,
      { applyMany: noop } as never,
      { applyMany: noop } as never,
      undefined,
      { child: () => ({ info: noop, warn: noop, error: noop, debug: noop }) } as never,
      WNATIVE,
      [],
      { applyMany: noop },
    );

    await indexer.handleEvent(buyAt(100, 0));
    const first = indexer.flush();
    await indexer.handleEvent(buyAt(101, 0));
    const second = indexer.flush();
    await Promise.all([first, second]);

    expect(maxDepth).toBe(1);
  });
});

describe("SwapIndexer historical valuation (V4SwapReconciler refills)", () => {
  const MANAGER = "0x8366a39cc670b4001a1121b8f6a443a643e40951";
  const POOL_ID = `0x${"ab".repeat(32)}`;
  const Q96 = 1n << 96n;

  /** The pool as stored TODAY: drained to dust, nothing like the pool at the trade. */
  const today: Pair = {
    ...pair(BASE, WNATIVE),
    address: POOL_ID.slice(0, 42),
    version: "v4",
    reserve0: "1",
    reserve1: "1",
    sqrtPriceX96: (Q96 * 1000n).toString(),
    lastBlock: 9_000,
    lastTs: 1_800_000_000,
  };

  function v4Swap(liquidity: bigint): DecodedEvent {
    return {
      abi: "UniswapV4PoolManager",
      event: "Swap",
      contract: MANAGER,
      block: 100,
      ts: 1_700_000_000,
      txHash: "0xtx",
      logIndex: 0,
      args: { id: POOL_ID, sender: TRADER, amount0: 10n, amount1: -20n, sqrtPriceX96: Q96, liquidity },
    } as unknown as DecodedEvent;
  }

  function harness() {
    const valued: Array<{ pair: Pair; at: unknown }> = [];
    const inserted: Swap[] = [];
    const noop = async () => {};
    const indexer = new SwapIndexer(
      { getKnown: async () => today } as never,
      {
        valueSwap: async (p: Pair, _a: string, _b: string, _c: string, _d: string, at?: unknown) => {
          valued.push({ pair: p, at });
          return { price: 2, priceUsd: 2, amountNative: 1, amountUsd: 1 };
        },
      } as never,
      txRepos({
        swaps: {
          insertMany: async (rows: Swap[]) => {
            inserted.push(...rows);
            return rows.map((r) => r.id);
          },
        },
        pairs: { updateSqrtPrice: noop, updateV3State: noop },
        swapArchive: { insertMany: noop },
      }),
      { applyMany: noop } as never,
      { applyMany: noop } as never,
      { applyMany: noop } as never,
      undefined,
      { child: () => ({ info: noop, warn: noop, error: noop, debug: noop }) } as never,
      WNATIVE,
      [MANAGER],
    );
    return { indexer, valued, inserted };
  }

  it("dust-checks a refill against the swap's own post-trade state, not today's reserves", async () => {
    const { indexer, valued } = harness();
    await indexer.handleEvent(v4Swap(10n ** 21n), { ethUsd: 1234 });
    expect(valued).toHaveLength(1);
    expect(valued[0].at).toEqual({ ethUsd: 1234 });
    // L = 1e21 at sqrtP = 1.0: both virtual reserves equal L. The state is the
    // trade's own, so it carries the trade's block and time, not the row's.
    expect(valued[0].pair).toMatchObject({
      address: today.address,
      reserve0: (10n ** 21n).toString(),
      reserve1: (10n ** 21n).toString(),
      sqrtPriceX96: Q96.toString(),
      lastBlock: 100,
      lastTs: 1_700_000_000,
    });
  });

  it("dust-checks a live swap against its own post-trade state too, with no historical context", async () => {
    // getKnown's row is cached with no expiry: a pool first seen at its
    // Initialize keeps zero reserves there, and one read after a restart keeps
    // that read's. The swap's own state is what the flush stores for the pool.
    const { indexer, valued } = harness();
    await indexer.handleEvent(v4Swap(10n ** 21n));
    expect(valued[0].at).toBeUndefined();
    expect(valued[0].pair).toMatchObject({
      address: today.address,
      reserve0: (10n ** 21n).toString(),
      reserve1: (10n ** 21n).toString(),
      sqrtPriceX96: Q96.toString(),
      lastBlock: 100,
      lastTs: 1_700_000_000,
    });
  });

  it("falls back to the stored pool row for a live swap that reports no active liquidity", async () => {
    const { indexer, valued, inserted } = harness();
    await indexer.handleEvent(v4Swap(0n));
    await indexer.flush();
    expect(valued[0].pair).toBe(today);
    expect(valued[0].at).toBeUndefined();
    expect(inserted[0]).toMatchObject({ price: 2, priceUsd: 2 });
  });

  it("writes a refill with no trade-time reserves (liquidity 0) unpriced rather than unchecked", async () => {
    const { indexer, inserted } = harness();
    await indexer.handleEvent(v4Swap(0n), { ethUsd: 1234 });
    await indexer.flush();
    expect(inserted).toHaveLength(1);
    expect(inserted[0]).toMatchObject({ price: null, priceUsd: null, amountNative: 1, amountUsd: 1 });
  });
});

/**
 * A v3 row's reserves are the pool's token balances, read at the chain head
 * when the pool is first stored and again only by V3StateRefresher, while its
 * last_ts follows the pool's swaps. On a pool without WETH, which the
 * stable-quoted valuation band-checks, the swap's own post-swap state stands
 * in for the row, as on v4. A v3 WETH pool keeps the stored row.
 */
describe("SwapIndexer valuation state for v3 swaps", () => {
  const Q96 = 1n << 96n;
  const OTHER = "0xcccc000000000000000000000000000000000000";
  /** The pool as stored: balances read long after the trade, under a last_ts its swaps keep current. */
  const stored = (token0: string, token1: string): Pair => ({
    ...pair(token0, token1),
    version: "v3",
    reserve0: "1",
    reserve1: "1",
    sqrtPriceX96: (Q96 * 1000n).toString(),
    lastBlock: 99,
    lastTs: 1_700_000_000,
  });

  function v3Swap(liquidity: bigint): DecodedEvent {
    return {
      abi: "UniswapV3Pool",
      event: "Swap",
      contract: POOL,
      block: 100,
      ts: 1_700_000_100,
      txHash: "0xtx",
      logIndex: 0,
      args: { amount0: -10n, amount1: 20n, recipient: TRADER, sqrtPriceX96: Q96, liquidity, tick: 0n },
    } as unknown as DecodedEvent;
  }

  function harness(row: Pair) {
    const valued: Pair[] = [];
    const inserted: Swap[] = [];
    const noop = async () => {};
    const indexer = new SwapIndexer(
      { ensure: async () => row } as never,
      {
        valueSwap: async (p: Pair) => {
          valued.push(p);
          return { price: 2, priceUsd: 2, amountNative: 1, amountUsd: 1 };
        },
      } as never,
      txRepos({
        swaps: {
          insertMany: async (rows: Swap[]) => {
            inserted.push(...rows);
            return rows.map((r) => r.id);
          },
        },
        pairs: { updateSqrtPrice: noop },
        swapArchive: { insertMany: noop },
      }),
      { applyMany: noop } as never,
      { applyMany: noop } as never,
      { applyMany: noop } as never,
      undefined,
      { child: () => ({ info: noop, warn: noop, error: noop, debug: noop }) } as never,
      WNATIVE,
    );
    return { indexer, valued, inserted };
  }

  it("values a swap on a pool without WETH against its own post-swap state, at its block and time", async () => {
    const { indexer, valued } = harness(stored(BASE, OTHER));
    await indexer.handleEvent(v3Swap(10n ** 21n));
    // L = 1e21 at sqrtP = 1.0: both virtual reserves equal L.
    expect(valued[0]).toMatchObject({
      address: POOL,
      version: "v3",
      reserve0: (10n ** 21n).toString(),
      reserve1: (10n ** 21n).toString(),
      sqrtPriceX96: Q96.toString(),
      lastBlock: 100,
      lastTs: 1_700_000_100,
    });
  });

  it("gives a swap on a pool without WETH that reports no active liquidity no USD price, keeping its USD", async () => {
    const row = stored(BASE, OTHER);
    const { indexer, valued, inserted } = harness(row);
    await indexer.handleEvent(v3Swap(0n));
    await indexer.flush();
    expect(valued[0]).toBe(row);
    expect(inserted[0]).toMatchObject({ price: 2, priceUsd: null, amountNative: 1, amountUsd: 1 });
  });

  it("keeps valuing a WETH pool's swap against the stored row, with or without active liquidity", async () => {
    for (const liquidity of [10n ** 21n, 0n]) {
      const row = stored(BASE, WNATIVE);
      const { indexer, valued, inserted } = harness(row);
      await indexer.handleEvent(v3Swap(liquidity));
      await indexer.flush();
      expect(valued[0]).toBe(row);
      expect(inserted[0]).toMatchObject({ price: 2, priceUsd: 2 });
    }
  });
});

/**
 * The native/USD reference is judged against the trade's block time (b1), so
 * the indexer must hand valueSwap the event's own timestamp, on the live path
 * (where it decides the rate) and on a refill alike.
 */
describe("SwapIndexer passes the trade's block time to the valuation", () => {
  it("hands valueSwap the event's block time, with and without a historical context", async () => {
    const seen: Array<{ at: unknown; tradeTs: unknown }> = [];
    const noop = async () => {};
    const indexer = new SwapIndexer(
      { ensure: async () => pair(BASE, WNATIVE) } as never,
      {
        valueSwap: async (
          _p: Pair,
          _a: string,
          _b: string,
          _c: string,
          _d: string,
          at?: unknown,
          tradeTs?: unknown,
        ) => {
          seen.push({ at, tradeTs });
          return { price: 1, priceUsd: 1, amountNative: 1, amountUsd: 1 };
        },
      } as never,
      txRepos({
        swaps: { insertMany: async (rows: Swap[]) => rows.map((r) => r.id) },
        pairs: { updateSqrtPrice: noop },
        swapArchive: { insertMany: noop },
      }),
      { applyMany: noop } as never,
      { applyMany: noop } as never,
      { applyMany: noop } as never,
      undefined,
      { child: () => ({ info: noop, warn: noop, error: noop, debug: noop }) } as never,
      WNATIVE,
    );
    const buy = v2({ amount0In: 0n, amount1In: 10n, amount0Out: 100n, amount1Out: 0n });

    await indexer.handleEvent({ ...buy, ts: 1_712_345_678 });
    await indexer.handleEvent({ ...buy, logIndex: 1, ts: 1_700_000_123 }, { ethUsd: 2000 });

    expect(seen).toEqual([
      { at: undefined, tradeTs: 1_712_345_678 },
      { at: { ethUsd: 2000 }, tradeTs: 1_700_000_123 },
    ]);
  });
});
