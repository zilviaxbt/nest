import { describe, expect, it } from "vitest";

import type { ArchivedSwap } from "../../interfaces";
import type { DecodedEvent, Pair } from "../../types";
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
    { insertMany: noop } as never,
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
    expect(rows[0]!.side).toBe("buy");
  });

  it("marks base entering the pool as a sell (V2, base = token0)", async () => {
    const rows = await archive({
      token0: BASE,
      token1: WNATIVE,
      event: v2({ amount0In: 100n, amount1In: 0n, amount0Out: 0n, amount1Out: 10n }),
    });
    expect(rows[0]!.side).toBe("sell");
  });

  it("tracks the base token when the pair is the other way round (V2, base = token1)", async () => {
    const buy = await archive({
      token0: WNATIVE,
      token1: BASE,
      event: v2({ amount0In: 10n, amount1In: 0n, amount0Out: 0n, amount1Out: 100n }),
    });
    expect(buy[0]!.side).toBe("buy");

    const sell = await archive({
      token0: WNATIVE,
      token1: BASE,
      event: v2({ amount0In: 0n, amount1In: 100n, amount0Out: 10n, amount1Out: 0n }),
    });
    expect(sell[0]!.side).toBe("sell");
  });

  it("reads V3's signed amounts (base = token0)", async () => {
    // amount0 negative: token0 left the pool.
    const buy = await archive({
      token0: BASE,
      token1: WNATIVE,
      event: v3({ amount0: -100n, amount1: 10n }),
    });
    expect(buy[0]!.side).toBe("buy");

    const sell = await archive({
      token0: BASE,
      token1: WNATIVE,
      event: v3({ amount0: 100n, amount1: -10n }),
    });
    expect(sell[0]!.side).toBe("sell");
  });

  it("reads V3's signed amounts (base = token1)", async () => {
    const buy = await archive({
      token0: WNATIVE,
      token1: BASE,
      event: v3({ amount0: 10n, amount1: -100n }),
    });
    expect(buy[0]!.side).toBe("buy");

    const sell = await archive({
      token0: WNATIVE,
      token1: BASE,
      event: v3({ amount0: -10n, amount1: 100n }),
    });
    expect(sell[0]!.side).toBe("sell");
  });

  it("does not report every swap as a buy", async () => {
    // The regression itself: the old expression was true for both of these,
    // because every executed swap has a positive output leg somewhere.
    const sides = [
      (await archive({
        token0: BASE,
        token1: WNATIVE,
        event: v2({ amount0In: 100n, amount1In: 0n, amount0Out: 0n, amount1Out: 10n }),
      }))[0]!.side,
      (await archive({
        token0: BASE,
        token1: WNATIVE,
        event: v2({ amount0In: 0n, amount1In: 10n, amount0Out: 100n, amount1Out: 0n }),
      }))[0]!.side,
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
    expect(rows[0]!.side).toBe("sell");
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
