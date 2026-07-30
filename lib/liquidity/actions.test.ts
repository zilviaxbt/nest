import { afterEach, describe, expect, it } from "vitest";
import { getAddress, type Address } from "viem";

import {
  MAX_SLIPPAGE_BPS,
  assertPoolIdentity,
  expectedV2Burn,
  minBpsFor,
  readPoolFee,
  setLiquidityReadClient,
  tokenDecimals,
  type LiquidityReadClient,
} from "./actions";
import { UNSUPPORTED_DEX_MESSAGE, V2_FACTORY, V3_FACTORY } from "./constants";

/**
 * Tests for the guards on the client-side liquidity path.
 *
 * Every function here stands between a user and a transaction that moves their
 * funds to the wrong place or at the wrong scale, and until now none of them was
 * covered. They are reachable in a test because actions.ts exposes its read client
 * as a seam; the write path still needs an EIP-1193 provider and is not covered.
 */

const POOL = getAddress("0x1111111111111111111111111111111111111111");
const OTHER_POOL = getAddress("0x2222222222222222222222222222222222222222");
const TOKEN_A = getAddress("0xaaaa000000000000000000000000000000000001");
const TOKEN_B = getAddress("0xbbbb000000000000000000000000000000000002");
const ZERO = "0x0000000000000000000000000000000000000000";

type Call = { address: string; functionName: string; args?: readonly unknown[] };

/**
 * A read client that answers from a lookup keyed by `functionName`, and records
 * every call so a test can assert what was NOT read.
 */
function fakeClient(
  answers: Record<string, unknown | ((call: Call) => unknown)>,
): { client: LiquidityReadClient; calls: Call[] } {
  const calls: Call[] = [];
  const client = {
    async readContract(call: Call) {
      calls.push(call);
      const answer = answers[call.functionName];
      if (answer === undefined) {
        throw new Error(`unstubbed read: ${call.functionName}`);
      }
      const value = typeof answer === "function" ? (answer as (c: Call) => unknown)(call) : answer;
      if (value instanceof Error) throw value;
      return value;
    },
    async simulateContract() {
      throw new Error("not used");
    },
    async getTransactionReceipt() {
      throw new Error("not used");
    },
  };
  return { client: client as unknown as LiquidityReadClient, calls };
}

afterEach(() => {
  setLiquidityReadClient(null);
});

describe("minBpsFor", () => {
  it("converts a tolerance into the retained fraction", () => {
    expect(minBpsFor(0)).toBe(10_000n);
    expect(minBpsFor(100)).toBe(9_900n); // the 1% default
    expect(minBpsFor(250)).toBe(9_750n);
  });

  it("caps the tolerance so a minimum can never reach zero", () => {
    // Without the cap these would retain nothing, i.e. accept any price at all.
    expect(minBpsFor(10_000)).toBe(BigInt(10_000 - MAX_SLIPPAGE_BPS));
    expect(minBpsFor(Number.POSITIVE_INFINITY)).toBe(BigInt(10_000 - MAX_SLIPPAGE_BPS));
  });

  it("treats a negative tolerance as zero rather than inflating the minimum", () => {
    // A minimum above the expected amount would revert every transaction.
    expect(minBpsFor(-1)).toBe(10_000n);
  });

  it("never returns a value that would zero out a minimum", () => {
    for (const bps of [0, 1, 100, 5_000, 9_999, 10_000, 1e9]) {
      expect((10n ** 18n * minBpsFor(bps)) / 10_000n).toBeGreaterThan(0n);
    }
  });
});

describe("tokenDecimals", () => {
  it("reads the value off the token rather than trusting a caller", async () => {
    const { client } = fakeClient({ decimals: 6 });
    setLiquidityReadClient(client);
    await expect(tokenDecimals(TOKEN_A)).resolves.toBe(6);
  });

  it("caches per address, since ERC-20 decimals are immutable", async () => {
    const { client, calls } = fakeClient({ decimals: 6 });
    setLiquidityReadClient(client);
    await tokenDecimals(TOKEN_A);
    await tokenDecimals(TOKEN_A);
    expect(calls.filter((c) => c.functionName === "decimals")).toHaveLength(1);
  });

  it("throws instead of assuming 18 when the read fails", async () => {
    // Assuming 18 for a 6-decimal token scales a deposit by 10^12, and because both
    // sides inflate together the slippage minimums do not catch it.
    const { client } = fakeClient({ decimals: new Error("rpc down") });
    setLiquidityReadClient(client);
    await expect(tokenDecimals(TOKEN_A)).rejects.toThrow(/could not read decimals/i);
  });

  it("rejects a nonsense value rather than using it as an exponent", async () => {
    const { client } = fakeClient({ decimals: 255 });
    setLiquidityReadClient(client);
    await expect(tokenDecimals(TOKEN_A)).rejects.toThrow(/unusable decimals/i);
  });
});

describe("readPoolFee", () => {
  it("returns the pool's own fee tier", async () => {
    const { client } = fakeClient({ fee: 500 });
    setLiquidityReadClient(client);
    await expect(readPoolFee(POOL)).resolves.toBe(500);
  });

  it("throws rather than falling back to 3000 when the read fails", async () => {
    // The fee selects the target pool for NFPM.mint, so a silent 3000 fallback
    // could point a deposit at a different pool than the one displayed.
    const { client } = fakeClient({ fee: new Error("rpc down") });
    setLiquidityReadClient(client);
    await expect(readPoolFee(POOL)).rejects.toThrow();
  });

  it("rejects an unusable fee", async () => {
    const { client } = fakeClient({ fee: 0 });
    setLiquidityReadClient(client);
    await expect(readPoolFee(POOL)).rejects.toThrow(/unusable fee tier/i);
  });
});

describe("assertPoolIdentity", () => {
  const v2 = {
    version: "v2" as const,
    poolAddress: POOL,
    tokenA: TOKEN_A,
    tokenB: TOKEN_B,
    requireLiquidity: true,
  };

  it("passes when the factory resolves to the selected pool and it has liquidity", async () => {
    const { client } = fakeClient({ getPair: POOL, getReserves: [10n, 20n, 0] });
    setLiquidityReadClient(client);
    await expect(assertPoolIdentity(v2)).resolves.toBeUndefined();
  });

  it("refuses when no pair exists, instead of letting the router create one", async () => {
    // UniswapV2Router02._addLiquidity creates the pair and, with zero reserves,
    // takes the desired amounts verbatim — so the slippage minimums are trivially
    // satisfied and the depositor silently seeds a new pool at their own price.
    const { client } = fakeClient({ getPair: ZERO });
    setLiquidityReadClient(client);
    await expect(assertPoolIdentity(v2)).rejects.toThrow(/no pool exists/i);
  });

  it("refuses when the router would resolve a different pair", async () => {
    // The chain runs more than one v2 factory; only one router is hardcoded.
    const { client } = fakeClient({ getPair: OTHER_POOL });
    setLiquidityReadClient(client);
    // Asserted against the shared constant so the UI's disabled-button copy and
    // this last-resort throw cannot drift apart.
    await expect(assertPoolIdentity(v2)).rejects.toThrow(UNSUPPORTED_DEX_MESSAGE);
  });

  it("reports a read failure as retryable rather than leaking a viem error", async () => {
    const { client } = fakeClient({ getPair: new Error("HttpRequestError: 429") });
    setLiquidityReadClient(client);
    await expect(assertPoolIdentity(v2)).rejects.toThrow(/try again in a moment/i);
  });

  it("refuses an empty pool for a deposit", async () => {
    const { client } = fakeClient({ getPair: POOL, getReserves: [0n, 0n, 0] });
    setLiquidityReadClient(client);
    await expect(assertPoolIdentity(v2)).rejects.toThrow(/no liquidity/i);
  });

  it("does not require liquidity for a withdrawal", async () => {
    // An empty pool is a reason not to deposit, not a reason to trap an exit.
    const { client, calls } = fakeClient({ getPair: POOL });
    setLiquidityReadClient(client);
    await expect(
      assertPoolIdentity({ ...v2, requireLiquidity: false }),
    ).resolves.toBeUndefined();
    expect(calls.map((c) => c.functionName)).not.toContain("getReserves");
  });

  it("matches addresses case-insensitively", async () => {
    const { client } = fakeClient({
      getPair: POOL.toLowerCase(),
      getReserves: [10n, 20n, 0],
    });
    setLiquidityReadClient(client);
    await expect(assertPoolIdentity(v2)).resolves.toBeUndefined();
  });

  it("asks the v2 factory with sorted tokens", async () => {
    const { client, calls } = fakeClient({ getPair: POOL, getReserves: [1n, 1n, 0] });
    setLiquidityReadClient(client);
    await assertPoolIdentity({ ...v2, tokenA: TOKEN_B, tokenB: TOKEN_A });
    const call = calls.find((c) => c.functionName === "getPair");
    expect(call?.address).toBe(V2_FACTORY);
    // token0 < token1 by address, regardless of the order the caller passed.
    expect(call?.args).toEqual([TOKEN_A, TOKEN_B]);
  });

  it("asks the v3 factory with the fee, since the fee selects the pool", async () => {
    const { client, calls } = fakeClient({ getPool: POOL });
    setLiquidityReadClient(client);
    await assertPoolIdentity({
      version: "v3",
      poolAddress: POOL,
      tokenA: TOKEN_A,
      tokenB: TOKEN_B,
      fee: 500,
      requireLiquidity: true,
    });
    const call = calls.find((c) => c.functionName === "getPool");
    expect(call?.address).toBe(V3_FACTORY);
    expect(call?.args).toEqual([TOKEN_A, TOKEN_B, 500]);
    // v3 liquidity lives in ticks, so a reserves read would be meaningless.
    expect(calls.map((c) => c.functionName)).not.toContain("getReserves");
  });
});

describe("expectedV2Burn", () => {
  it("returns each side's pro-rata share of current reserves", async () => {
    const { client } = fakeClient({
      getReserves: [1_000n, 4_000n, 0],
      totalSupply: 100n,
      token0: TOKEN_A,
    });
    setLiquidityReadClient(client);
    // A quarter of the LP supply redeems a quarter of each reserve.
    await expect(expectedV2Burn(POOL, 25n)).resolves.toEqual({
      token0: TOKEN_A,
      amount0: 250n,
      amount1: 1_000n,
    });
  });

  it("reports the pair's own token0 so minimums map to the right argument", async () => {
    // removeLiquidity's minimums follow (tokenA, tokenB) argument order, which is
    // not necessarily the pair's ordering — swapping them caps the wrong side.
    const { client } = fakeClient({
      getReserves: [1n, 2n, 0],
      totalSupply: 10n,
      token0: TOKEN_B,
    });
    setLiquidityReadClient(client);
    await expect(expectedV2Burn(POOL, 10n)).resolves.toMatchObject({ token0: TOKEN_B });
  });

  it("refuses a pool with no supply rather than dividing by zero", async () => {
    const { client } = fakeClient({
      getReserves: [1n, 1n, 0],
      totalSupply: 0n,
      token0: TOKEN_A,
    });
    setLiquidityReadClient(client);
    await expect(expectedV2Burn(POOL, 1n)).rejects.toThrow(/no liquidity/i);
  });

  it("floors rather than over-promising, so the minimum stays achievable", async () => {
    const { client } = fakeClient({
      getReserves: [10n, 10n, 0],
      totalSupply: 3n,
      token0: TOKEN_A,
    });
    setLiquidityReadClient(client);
    // 10 * 1 / 3 = 3.33 -> 3. Rounding up would make the minimum unreachable.
    const burn = await expectedV2Burn(POOL, 1n);
    expect(burn.amount0).toBe(3n);
  });
});

describe("the read-client seam", () => {
  it("restores the real client when cleared, so tests cannot leak into each other", async () => {
    const { client } = fakeClient({ decimals: 6 });
    setLiquidityReadClient(client);
    expect(await tokenDecimals(TOKEN_A)).toBe(6);

    setLiquidityReadClient(null);
    const { client: other } = fakeClient({ decimals: 8 });
    setLiquidityReadClient(other);
    // 8, not the cached 6 — clearing the seam also clears the decimals cache.
    expect(await tokenDecimals(TOKEN_A)).toBe(8);
  });
});

// Referenced so the address constants stay honest if the module is refactored.
const _addressType: Address = POOL;
void _addressType;
