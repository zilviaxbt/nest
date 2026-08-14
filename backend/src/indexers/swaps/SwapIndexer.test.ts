import { describe, expect, it } from "vitest";

import type { ArchivedSwap } from "../../interfaces";
import type { DecodedEvent, Pair, Swap } from "../../types";
import { SwapIndexer } from "./SwapIndexer";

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
    // The swaps repo must report which ids were genuinely new — the flush feeds
    // rollups/archive only those, so a void fake would silence the whole batch.
    { insertMany: async (rows: Swap[]) => rows.map((r) => r.id) } as never,
    { updateSqrtPrice: noop } as never,
    { applyMany: noop } as never,
    { applyMany: noop } as never,
    { applyMany: noop } as never,
    {
      insertMany: async (rows: ArchivedSwap[]) => {
        written.push(...rows);
      },
    } as never,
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
    { insertMany: noop } as never,
    { updateSqrtPrice: noop } as never,
    { applyMany: noop } as never,
    { applyMany: noop } as never,
    { applyMany: noop } as never,
    { insertMany: noop } as never,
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
      { insertMany: async (rows: Swap[]) => rows.map((r) => r.id) } as never,
      {
        updateSqrtPrice: async (address: string, sqrtPriceX96: string, block: number, ts: number) => {
          writes.push({ address, sqrtPriceX96, block, ts });
        },
      } as never,
      { applyMany: noop } as never,
      { applyMany: noop } as never,
      { applyMany: noop } as never,
      { insertMany: noop } as never,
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
      {
        // Honors the real contract: only ids the PK did not already hold come
        // back, and a re-sent id is silently dropped (INSERT OR IGNORE /
        // ON CONFLICT DO NOTHING).
        insertMany: async (rows: Swap[]) => {
          const fresh = rows.filter((r) => !existing.has(r.id));
          for (const r of fresh) existing.add(r.id);
          return fresh.map((r) => r.id);
        },
      } as never,
      { updateSqrtPrice: noop } as never,
      { applyMany: async (b: Swap[]) => void candleBatches.push(b) } as never,
      { applyMany: async (b: Swap[]) => void volumeBatches.push(b) } as never,
      { applyMany: async (b: Swap[]) => void traderBatches.push(b) } as never,
      { insertMany: async (rows: ArchivedSwap[]) => void archived.push(...rows) } as never,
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
      {
        insertMany: async (rows: Swap[]) => {
          if (remainingFailures > 0) {
            remainingFailures--;
            throw new Error("connection reset");
          }
          inserted.push(rows.map((r) => r.id));
          return rows.map((r) => r.id);
        },
      } as never,
      { updateSqrtPrice: noop } as never,
      { applyMany: noop } as never,
      { applyMany: noop } as never,
      { applyMany: async (b: Swap[]) => void traderBatches.push(b) } as never,
      { insertMany: async () => [] } as never,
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
