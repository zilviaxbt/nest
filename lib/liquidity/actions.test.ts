import { afterEach, describe, expect, it, vi } from "vitest";
import {
  decodeFunctionData,
  getAddress,
  maxUint256,
  parseUnits,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  type Address,
  type EIP1193Provider,
} from "viem";

import { ERC20_ABI, V2_ROUTER_ABI } from "./abis";
import {
  DEFAULT_SLIPPAGE_BPS,
  MAX_SLIPPAGE_BPS,
  addLiquidity,
  assertPoolIdentity,
  depositDisclosure,
  expectedV2Burn,
  minAmountDisplay,
  minBpsFor,
  parseLiquidityAmount,
  readPoolFee,
  removeV2Liquidity,
  setLiquidityReadClient,
  tokenDecimals,
  positionsForPool,
  quoteOtherAmount,
  removeV3Liquidity,
  truncateDecimalAmount,
  advanceLiquidityTransaction,
  checkLiquidityTransaction,
  LIQUIDITY_DROPPED_HEAD_MARGIN_MS,
  LIQUIDITY_VERDICT_HOLD_MS,
  POSITION_POOL_MISMATCH_MESSAGE,
  type V3Position,
  withdrawalDisclosure,
  type LiquidityReadClient,
  type LiquiditySuspicion,
} from "./actions";
import {
  LIQUIDITY_BUSY_MESSAGE,
  LIQUIDITY_DEADLINE_MARGIN_MS,
  LIQUIDITY_DEADLINE_SECONDS,
  LIQUIDITY_STUCK_AFTER_MS,
  LiquidityPendingError,
  readLiquidityTransaction,
  resetLiquidityTransactionsForTests,
  writeLiquidityTransaction,
  type LiquidityTransaction,
} from "./pending";
import { TARGET_CHAIN } from "@/lib/wallet/chain";
import {
  UNSUPPORTED_DEX_MESSAGE,
  V2_FACTORY,
  V2_ROUTER,
  V3_FACTORY,
  V3_POSITION_MANAGER,
  WETH_ADDRESS,
} from "./constants";

/**
 * Tests for the client-side liquidity path.
 *
 * Every function here stands between a user and a transaction that moves their
 * funds to the wrong place or at the wrong scale. The read guards are reachable
 * because actions.ts exposes its read client as a seam; the write path is reachable
 * because an EIP-1193 provider is one method, so it is stubbed below rather than
 * left as the one part of a money path nothing exercises.
 */

const POOL = getAddress("0x1111111111111111111111111111111111111111");
const OTHER_POOL = getAddress("0x2222222222222222222222222222222222222222");
const TOKEN_A = getAddress("0xaaaa000000000000000000000000000000000001");
const TOKEN_B = getAddress("0xbbbb000000000000000000000000000000000002");
const OWNER = getAddress("0xcccc000000000000000000000000000000000003");
const WETH = getAddress(WETH_ADDRESS);
/** Sorts below WETH, so a pair with it puts WETH in the token1 slot. */
const LOW_TOKEN = getAddress("0x0000000000000000000000000000000000000005");
const ZERO = "0x0000000000000000000000000000000000000000";

type Call = { address: string; functionName: string; args?: readonly unknown[] };

type TxRequest = {
  from: string;
  to: string;
  data: `0x${string}`;
  chainId?: string;
  value?: string;
};

/**
 * A read client that answers from a lookup keyed by `functionName`, and records
 * every call so a test can assert what was NOT read.
 *
 * `log` interleaves reads, receipts and (via fakeProvider) sends in one ordered
 * list. Order is the whole point on this path: an approval mined after the call it
 * was meant to authorise is not an approval.
 */
function fakeClient(
  answers: Record<string, unknown | ((call: Call) => unknown)>,
): { client: LiquidityReadClient; calls: Call[]; log: string[] } {
  const calls: Call[] = [];
  const log: string[] = [];
  const client = {
    async readContract(call: Call) {
      calls.push(call);
      log.push(`read:${call.functionName}`);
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
    async getTransactionReceipt({ hash }: { hash: string }) {
      log.push(`receipt:${hash}`);
      return { status: "success" };
    },
  };
  return { client: client as unknown as LiquidityReadClient, calls, log };
}

/**
 * The wallet side of the seam: enough of EIP-1193 to record what would have been
 * broadcast. `chainIdHex` defaults to the chain the app targets so ensureTargetChain
 * is satisfied without a switch; override it to model a wallet elsewhere.
 */
function fakeProvider(
  log: string[],
  opts?: { chainIdHex?: string },
): { provider: EIP1193Provider; sent: TxRequest[] } {
  const sent: TxRequest[] = [];
  const provider = {
    async request({ method, params }: { method: string; params?: unknown[] }) {
      if (method === "eth_chainId") return opts?.chainIdHex ?? TARGET_CHAIN.chainIdHex;
      if (method === "eth_sendTransaction") {
        const req = (params as TxRequest[])[0];
        sent.push(req);
        log.push(`send:${req.to.toLowerCase()}`);
        return `0x${String(sent.length).padStart(64, "0")}`;
      }
      log.push(`rpc:${method}`);
      throw new Error(`unexpected provider call: ${method}`);
    },
  };
  return { provider: provider as unknown as EIP1193Provider, sent };
}

/** The ordered sends and confirmations, with the reads stripped out. */
function txOrder(log: string[]): string[] {
  return log.filter((e) => e.startsWith("send:") || e.startsWith("receipt:"));
}

function sendsTo(sent: TxRequest[]): string[] {
  return sent.map((t) => t.to.toLowerCase());
}

function decodeApproval(tx: TxRequest): { spender: string; amount: bigint } {
  const { functionName, args } = decodeFunctionData({ abi: ERC20_ABI, data: tx.data });
  if (functionName !== "approve") throw new Error(`not an approval: ${functionName}`);
  const [spender, amount] = args as readonly [Address, bigint];
  return { spender, amount };
}

function decodeRouterCall(tx: TxRequest): { functionName: string; args: readonly unknown[] } {
  const decoded = decodeFunctionData({ abi: V2_ROUTER_ABI, data: tx.data });
  return { functionName: decoded.functionName, args: decoded.args as readonly unknown[] };
}

afterEach(() => {
  // Forget every tracked broadcast and in-flight reservation, so no test starts
  // blocked by the pending record or the wallet reservation another one left.
  resetLiquidityTransactionsForTests();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  setLiquidityReadClient(null);
  vi.unstubAllEnvs();
  vi.resetModules();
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
    // In the house fail-closed words, not as a raw viem error.
    await expect(readPoolFee(POOL)).rejects.toThrow(/could not read this pool's fee tier.*try again in a moment/i);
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

describe("sendTx", () => {
  const removeCall = (provider: EIP1193Provider) => ({
    provider,
    owner: OWNER,
    pair: POOL,
    tokenA: TOKEN_A,
    tokenB: TOKEN_B,
    liquidity: 50n,
  });

  it("refuses when the app targets a chain these addresses are not deployed on", async () => {
    // Every address in ./constants is a chain-4663 deployment; the chain the wallet
    // is pointed at comes from NEXT_PUBLIC_CHAIN_ID. On chain 1 the router address
    // is somebody else's contract, or nobody's.
    vi.resetModules();
    vi.stubEnv("NEXT_PUBLIC_CHAIN_ID", "1");
    const mod = await import("./actions");

    const { client, log } = fakeClient({ getPair: POOL, allowance: 0n });
    // A wallet already sitting on chain 1, so nothing but this guard stands between
    // the calldata and a broadcast.
    const { provider, sent } = fakeProvider(log, { chainIdHex: "0x1" });
    mod.setLiquidityReadClient(client);

    await expect(mod.removeV2Liquidity(removeCall(provider))).rejects.toThrow(
      /refusing to send/i,
    );
    expect(sent).toEqual([]);
    mod.setLiquidityReadClient(null);
  });

  it("pins the target chain in every request it broadcasts", async () => {
    // A compliant wallet rejects a mismatch rather than broadcasting chain-specific
    // calldata wherever it happens to be pointed.
    const { client, log } = fakeClient({
      getPair: POOL,
      allowance: 0n,
      getReserves: [1_000n, 8_000n, 0],
      totalSupply: 100n,
      token0: TOKEN_A,
    });
    const { provider, sent } = fakeProvider(log);
    setLiquidityReadClient(client);

    await removeV2Liquidity(removeCall(provider));

    expect(sent).toHaveLength(2);
    for (const tx of sent) {
      expect(tx.chainId).toBe(TARGET_CHAIN.chainIdHex);
      expect(tx.from).toBe(OWNER);
    }
  });
});

describe("ensureApproval", () => {
  const answers = (allowance: bigint) => ({
    getPair: POOL,
    allowance,
    getReserves: [1_000n, 8_000n, 0],
    totalSupply: 100n,
    token0: TOKEN_A,
  });

  const remove = (provider: EIP1193Provider, approvalMode?: "exact" | "unlimited") =>
    removeV2Liquidity({
      provider,
      owner: OWNER,
      pair: POOL,
      tokenA: TOKEN_A,
      tokenB: TOKEN_B,
      liquidity: 50n,
      approvalMode,
    });

  it("skips the approval when the standing allowance already covers the amount", async () => {
    const { client, log } = fakeClient(answers(50n));
    const { provider, sent } = fakeProvider(log);
    setLiquidityReadClient(client);

    await remove(provider);

    // One transaction, and it is the router call — no redundant approval to sign.
    expect(sendsTo(sent)).toEqual([V2_ROUTER.toLowerCase()]);
  });

  it("approves, waits for that to confirm, and only then transacts", async () => {
    const { client, log } = fakeClient(answers(0n));
    const { provider, sent } = fakeProvider(log);
    setLiquidityReadClient(client);

    await remove(provider);

    const order = txOrder(log);
    // An approval broadcast after the call it authorises, or not waited on, is
    // worthless — the router call would revert for want of an allowance.
    expect(order.map((e) => e.split(":")[0])).toEqual([
      "send",
      "receipt",
      "send",
      "receipt",
    ]);
    expect(order[0]).toBe(`send:${POOL.toLowerCase()}`);
    expect(order[2]).toBe(`send:${V2_ROUTER.toLowerCase()}`);
    expect(decodeApproval(sent[0]).spender).toBe(V2_ROUTER);
  });

  it("approves exactly what the transaction spends by default", async () => {
    const { client, log } = fakeClient(answers(0n));
    const { provider, sent } = fakeProvider(log);
    setLiquidityReadClient(client);

    await remove(provider);

    expect(decodeApproval(sent[0]).amount).toBe(50n);
  });

  it("approves maxUint256 only when the user opts into an unlimited allowance", async () => {
    const { client, log } = fakeClient(answers(0n));
    const { provider, sent } = fakeProvider(log);
    setLiquidityReadClient(client);

    await remove(provider, "unlimited");

    expect(decodeApproval(sent[0]).amount).toBe(maxUint256);
  });

  it("clears a partial allowance first, since some ERC-20s reject a direct change", async () => {
    const { client, log } = fakeClient(answers(20n));
    const { provider, sent } = fakeProvider(log);
    setLiquidityReadClient(client);

    await remove(provider);

    expect(sendsTo(sent)).toEqual([
      POOL.toLowerCase(),
      POOL.toLowerCase(),
      V2_ROUTER.toLowerCase(),
    ]);
    expect(decodeApproval(sent[0]).amount).toBe(0n);
    expect(decodeApproval(sent[1]).amount).toBe(50n);
  });
});

describe("removeV2Liquidity", () => {
  // A quarter-ish of a lopsided pool, so the two minimums can never be confused:
  // 1000 * 50/100 * 0.99 = 495 and 8000 * 50/100 * 0.99 = 3960.
  const reserves = {
    getPair: POOL,
    allowance: maxUint256,
    getReserves: [1_000n, 8_000n, 0],
    totalSupply: 100n,
  };
  const MIN_RESERVE0 = 495n;
  const MIN_RESERVE1 = 3_960n;

  async function removeAndDecode(
    answers: Record<string, unknown>,
    params: { tokenA: Address; tokenB: Address },
  ) {
    const { client, log } = fakeClient(answers);
    const { provider, sent } = fakeProvider(log);
    setLiquidityReadClient(client);
    await removeV2Liquidity({
      provider,
      owner: OWNER,
      pair: POOL,
      tokenA: params.tokenA,
      tokenB: params.tokenB,
      liquidity: 50n,
    });
    return decodeRouterCall(sent[sent.length - 1]);
  }

  it("caps each side of removeLiquidity by the reserve that side actually holds", async () => {
    // The pair holds tokenA as token1, so tokenA's floor comes from reserve1.
    const call = await removeAndDecode(
      { ...reserves, token0: TOKEN_B },
      { tokenA: TOKEN_A, tokenB: TOKEN_B },
    );
    expect(call.functionName).toBe("removeLiquidity");
    expect(call.args).toEqual([
      TOKEN_A,
      TOKEN_B,
      50n,
      MIN_RESERVE1,
      MIN_RESERVE0,
      OWNER,
      expect.any(BigInt),
    ]);
  });

  it("follows the pair's own ordering, not the caller's argument order", async () => {
    // Same call, opposite pair ordering: the minimums must swap with it. Wiring
    // these to the argument order instead caps the wrong side, which reverts at
    // best and accepts a sandwiched payout at worst.
    const call = await removeAndDecode(
      { ...reserves, token0: TOKEN_A },
      { tokenA: TOKEN_A, tokenB: TOKEN_B },
    );
    expect(call.args).toEqual([
      TOKEN_A,
      TOKEN_B,
      50n,
      MIN_RESERVE0,
      MIN_RESERVE1,
      OWNER,
      expect.any(BigInt),
    ]);
  });

  it("splits removeLiquidityETH's two minimums by which slot holds WETH", async () => {
    // WETH sorts below 0xbbbb…, so it is this pair's token0: the ETH minimum comes
    // from reserve0 and the token minimum from reserve1.
    const call = await removeAndDecode(
      { ...reserves, token0: WETH },
      { tokenA: WETH, tokenB: TOKEN_B },
    );
    expect(call.functionName).toBe("removeLiquidityETH");
    expect(call.args).toEqual([
      TOKEN_B,
      50n,
      MIN_RESERVE1,
      MIN_RESERVE0,
      OWNER,
      expect.any(BigInt),
    ]);
  });

  it("swaps that split when WETH is the pair's token1 instead", async () => {
    // 0x0000…05 sorts below WETH, so here WETH is token1 and the two minimums
    // exchange places. removeLiquidityETH's argument order does not.
    const call = await removeAndDecode(
      { ...reserves, token0: LOW_TOKEN },
      { tokenA: WETH, tokenB: LOW_TOKEN },
    );
    expect(call.functionName).toBe("removeLiquidityETH");
    expect(call.args).toEqual([
      LOW_TOKEN,
      50n,
      MIN_RESERVE0,
      MIN_RESERVE1,
      OWNER,
      expect.any(BigInt),
    ]);
  });

  it("records the deadline its calldata carries, so tracking knows when it runs out", async () => {
    const call = await removeAndDecode({ ...reserves, token0: TOKEN_A }, { tokenA: TOKEN_A, tokenB: TOKEN_B });
    expect(readLiquidityTransaction(OWNER)?.deadline).toBe(Number(call.args[6] as bigint));
  });
});

describe("addLiquidity", () => {
  const add = (provider: EIP1193Provider, over: Partial<Parameters<typeof addLiquidity>[0]>) =>
    addLiquidity({
      provider,
      owner: OWNER,
      version: "v2",
      poolAddress: POOL,
      tokenA: TOKEN_A,
      tokenB: TOKEN_B,
      amountA: "1",
      amountB: "2",
      ...over,
    });

  it("sends nothing when the router would resolve a different pool", async () => {
    const { client, log } = fakeClient({
      decimals: 18,
      getPair: OTHER_POOL,
      allowance: 0n,
    });
    const { provider, sent } = fakeProvider(log);
    setLiquidityReadClient(client);

    await expect(add(provider, {})).rejects.toThrow(UNSUPPORTED_DEX_MESSAGE);
    // Not even the approval: an allowance granted for a deposit that is then
    // refused is a standing permission the user got nothing for.
    expect(sent).toEqual([]);
    expect(log).not.toContain("read:allowance");
  });

  it("sends nothing when no v3 pool exists at the pool's own fee tier", async () => {
    const { client, log } = fakeClient({
      decimals: 18,
      fee: 500,
      getPool: ZERO,
      allowance: 0n,
    });
    const { provider, sent } = fakeProvider(log);
    setLiquidityReadClient(client);

    await expect(add(provider, { version: "v3" })).rejects.toThrow(/no pool exists/i);
    expect(sent).toEqual([]);
  });

  it("scales each side by its own decimals and caps the right addLiquidityETH argument", async () => {
    const { client, log } = fakeClient({
      decimals: (c: Call) => (c.address === WETH ? 18 : 6),
      getPair: POOL,
      getReserves: [1n, 1n, 0],
      allowance: 0n,
    });
    const { provider, sent } = fakeProvider(log);
    setLiquidityReadClient(client);

    await add(provider, { tokenA: WETH, tokenB: TOKEN_B, amountA: "1", amountB: "2000" });

    const tokenAmt = parseUnits("2000", 6);
    const ethAmt = parseUnits("1", 18);
    const call = decodeRouterCall(sent[sent.length - 1]);
    expect(call.functionName).toBe("addLiquidityETH");
    expect(call.args).toEqual([
      TOKEN_B,
      tokenAmt,
      (tokenAmt * 9_900n) / 10_000n,
      (ethAmt * 9_900n) / 10_000n,
      OWNER,
      expect.any(BigInt),
    ]);
    // The ETH side rides as value, so only the ERC-20 side needs an allowance.
    expect(sendsTo(sent)).toEqual([TOKEN_B.toLowerCase(), V2_ROUTER.toLowerCase()]);
    expect(decodeApproval(sent[0]).amount).toBe(tokenAmt);
    expect(sent[sent.length - 1].value).toBe(`0x${ethAmt.toString(16)}`);
  });
});

describe("quoteOtherAmount", () => {
  // Every quote below is one the app generates itself, so a deposit that refuses
  // it is a deposit the user cannot make without retyping the number.
  it("cuts a 6-decimal quote so the deposit accepts it", () => {
    const amount = quoteOtherAmount("1", 1, 0.25001234, 6);
    expect(amount).toBe("0.250012");
    expect(parseLiquidityAmount(amount, 6)).toBe(250_012n);
  });

  it("cuts a quote to a 2-decimal token's precision", () => {
    const amount = quoteOtherAmount("1", 1, 12.3456, 2);
    expect(amount).toBe("12.34");
    expect(parseLiquidityAmount(amount, 2)).toBe(1_234n);
  });

  it("cuts a quote below 1e-4 to an 8-decimal token's precision", () => {
    const amount = quoteOtherAmount("1", 1, 0.000012345679, 8);
    expect(amount).toBe("0.00001234");
    expect(parseLiquidityAmount(amount, 8)).toBe(1_234n);
  });

  it("writes a memecoin-sized quote as a plain decimal", () => {
    // 1000 MEME in a pool pricing it at 1e-10 ETH: 1e-7 ETH, which toPrecision
    // would write as "1.0000000e-7" and parseUnits would refuse.
    const amount = quoteOtherAmount("1000", 1e12, 100, 18);
    expect(amount).toBe("0.0000001");
    expect(parseLiquidityAmount(amount, 18)).toBe(100_000_000_000n);
  });

  it("rounds down, never up, so a quote never asks for more than the reserves imply", () => {
    expect(quoteOtherAmount("1", 1, 0.99999999, 6)).toBe("0.999999");
  });

  it("drops trailing zeros and gives no quote when nothing survives the cut", () => {
    expect(quoteOtherAmount("1", 1, 2, 18)).toBe("2");
    expect(quoteOtherAmount("1", 1e12, 1, 6)).toBe("");
  });

  it("leaves the quote uncut while the decimals are unknown", () => {
    expect(quoteOtherAmount("1", 1, 0.25001234)).toBe("0.25001234");
  });
});

describe("truncateDecimalAmount", () => {
  it("cuts the fraction, keeps the integer part and drops trailing zeros", () => {
    expect(truncateDecimalAmount("12.345600", 4)).toBe("12.3456");
    expect(truncateDecimalAmount("12.345600", 0)).toBe("12");
    expect(truncateDecimalAmount("007.50", 6)).toBe("7.5");
  });

  it("returns an empty string for zero rather than a zero amount", () => {
    expect(truncateDecimalAmount("0.0000001", 6)).toBe("");
    expect(truncateDecimalAmount("", 6)).toBe("");
  });

  it("leaves text that is not a plain decimal for the parser to refuse", () => {
    expect(truncateDecimalAmount("1e+21", 6)).toBe("1e+21");
  });
});

describe("minAmountDisplay", () => {
  it("applies the same tolerance the router will enforce", () => {
    expect(minAmountDisplay("100", DEFAULT_SLIPPAGE_BPS)).toBe("99");
    expect(minAmountDisplay("1", 250)).toBe("0.975");
  });

  it("shows nothing rather than a wrong number for input that is not an amount", () => {
    for (const v of ["", "  ", "abc", "0", "-1", "1e18"]) {
      expect(minAmountDisplay(v, DEFAULT_SLIPPAGE_BPS)).toBe("");
    }
  });

  it("cuts an 18-decimal floor to six significant figures", () => {
    // Enforced: ceil(1.234567890123456789e18 * 0.99) = 1.222222211222222222e18 wei.
    expect(minAmountDisplay("1.234567890123456789", DEFAULT_SLIPPAGE_BPS, 18)).toBe("1.22222");
    expect(minAmountDisplay("0.0000123456789", DEFAULT_SLIPPAGE_BPS, 18)).toBe("0.0000122222");
  });

  it("rounds the shown floor down, never above the floor enforced", () => {
    // 1.9999999 at 0% tolerance enforces exactly 1.9999999; rounding to six
    // figures would print 2, a floor the router does not promise.
    expect(minAmountDisplay("1.9999999", 0, 18)).toBe("1.99999");
  });

  it("keeps every whole-number digit of a large floor", () => {
    expect(minAmountDisplay("123456.789", DEFAULT_SLIPPAGE_BPS, 18)).toBe("122222");
    expect(minAmountDisplay("10000000", DEFAULT_SLIPPAGE_BPS, 18)).toBe("9900000");
  });
});

describe("depositDisclosure", () => {
  const base = {
    version: "v2" as const,
    symbolA: "ETH",
    symbolB: "USDC",
    amountA: "1",
    amountB: "2000",
  };

  it("states the tolerance, both minimums and the spender before anything is signed", () => {
    const rows = depositDisclosure(base);
    const by = (label: string) => rows.find((r) => r.label === label);
    expect(by("Max slippage")?.value).toBe("1%");
    expect(by("Minimum ETH")?.value).toBe("0.99 ETH");
    expect(by("Minimum USDC")?.value).toBe("1980 USDC");
    expect(by("Approving")?.address).toBe(V2_ROUTER);
  });

  it("names the position manager for v3, which is a different spender entirely", () => {
    const rows = depositDisclosure({ ...base, version: "v3" });
    expect(rows.find((r) => r.label === "Approving")?.address).toBe(V3_POSITION_MANAGER);
  });

  it("says when the allowance is unlimited instead of leaving it implicit", () => {
    const exact = depositDisclosure(base);
    const unlimited = depositDisclosure({ ...base, approvalMode: "unlimited" });
    expect(exact.find((r) => r.label === "Approval amount")?.value).toMatch(
      /only the amounts above/i,
    );
    expect(unlimited.find((r) => r.label === "Approval amount")?.value).toMatch(
      /unlimited/i,
    );
  });

  it("shows the tolerance that will apply, not the one that was asked for", () => {
    const rows = depositDisclosure({ ...base, slippageBps: 9_999 });
    expect(rows.find((r) => r.label === "Max slippage")?.value).toBe(
      `${MAX_SLIPPAGE_BPS / 100}%`,
    );
  });
});

describe("withdrawalDisclosure", () => {
  it("does not predict a minimum it cannot know until the burn executes", () => {
    const rows = withdrawalDisclosure({ version: "v2", lpAmount: "0.0031" });
    expect(rows.find((r) => r.label === "Minimum received")?.value).toMatch(/quoted on chain/i);
    expect(rows.find((r) => r.label === "Approving")?.address).toBe(V2_ROUTER);
  });

  it("reports that a v3 withdrawal grants no allowance at all", () => {
    const rows = withdrawalDisclosure({ version: "v3" });
    expect(rows.find((r) => r.label === "Approving")?.address).toBeUndefined();
    expect(rows.some((r) => r.label === "Approval amount")).toBe(false);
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

describe("liquidity review regressions", () => {
  const addParams = (provider: EIP1193Provider) => ({
    provider, owner: OWNER, version: "v2" as const, poolAddress: POOL,
    tokenA: TOKEN_A, tokenB: TOKEN_B, amountA: "1", amountB: "1", useNativeEth: false,
  });

  it("rejects rounding a low-decimal deposit upward before any approval", async () => {
    const { client, log } = fakeClient({ decimals: 0 });
    const { provider, sent } = fakeProvider(log);
    setLiquidityReadClient(client);
    await expect(addLiquidity({ ...addParams(provider), amountA: "1.6" })).rejects.toThrow("0 decimal places");
    expect(sent).toEqual([]);
  });

  it("rounds positive minimums upward and discloses the same discrete floor", async () => {
    const { client, log } = fakeClient({ decimals: 0, getPair: POOL, getReserves: [10n, 10n, 0], allowance: 0n });
    const { provider, sent } = fakeProvider(log);
    setLiquidityReadClient(client);
    await addLiquidity(addParams(provider));
    const call = decodeRouterCall(sent.at(-1)!);
    expect(call.args.slice(2, 6)).toEqual([1n, 1n, 1n, 1n]);
    expect(minAmountDisplay("1", 100, 0)).toBe("1");
    expect(minAmountDisplay("1.6", 100, 0)).toBe("");
    expect(minAmountDisplay("0.000001", 100, 6)).toBe("0.000001");
  });

  it("returns a plain decimal autoquote that can be encoded", () => {
    const amount = quoteOtherAmount("1", 1_000_000_000, 1);
    expect(amount).not.toMatch(/[eE]/);
    expect(parseUnits(amount, 18)).toBe(1_000_000_000n);
  });

  it("matches only NFTs from the chosen token pair and fee tier", () => {
    const base: V3Position = { tokenId: 1n, token0: TOKEN_A, token1: TOKEN_B, fee: 500,
      tickLower: -10, tickUpper: 10, liquidity: 10n, tokensOwed0: 0n, tokensOwed1: 0n };
    const positions = [base, { ...base, tokenId: 2n, fee: 3000 }];
    expect(positionsForPool(positions, TOKEN_B, TOKEN_A, 3000).map(p => p.tokenId)).toEqual([2n]);
    expect(positionsForPool(positions, TOKEN_A, TOKEN_B, null)).toEqual([]);
  });

  it("refuses an NFT from another pool before simulating or sending its withdrawal", async () => {
    const position = [0n, ZERO, TOKEN_A, TOKEN_B, 500, -10, 10, 10n, 0n, 0n, 0n, 0n];
    const { client, log } = fakeClient({ positions: position, getPool: OTHER_POOL });
    const { provider, sent } = fakeProvider(log);
    setLiquidityReadClient(client);
    await expect(removeV3Liquidity({ provider, owner: OWNER, tokenId: 1n, poolAddress: POOL, liquidity: 10n }))
      .rejects.toThrow(POSITION_POOL_MISMATCH_MESSAGE);
    expect(sent).toEqual([]);
  });

  it("reports a failed position read as retryable, before any pool lookup or send", async () => {
    const { client, log } = fakeClient({ positions: new Error("HttpRequestError: 429") });
    const { provider, sent } = fakeProvider(log);
    setLiquidityReadClient(client);
    await expect(removeV3Liquidity({ provider, owner: OWNER, tokenId: 1n, poolAddress: POOL, liquidity: 10n }))
      .rejects.toThrow(/could not read this position.*try again in a moment/i);
    expect(log).not.toContain("read:getPool");
    expect(sent).toEqual([]);
  });

  it("retains the broadcast hash on receipt failure and refuses a duplicate deposit", async () => {
    vi.useFakeTimers();
    const { client, log } = fakeClient({ decimals: 18, getPair: POOL, getReserves: [10n, 10n, 0], allowance: maxUint256 });
    let available = false;
    client.getTransactionReceipt = vi.fn(async () => {
      if (!available) throw new Error("receipt unavailable");
      return { status: "success" };
    }) as unknown as LiquidityReadClient["getTransactionReceipt"];
    const { provider, sent } = fakeProvider(log);
    setLiquidityReadClient(client);
    const onBroadcast = vi.fn((hash: `0x${string}`) => {
      expect(readLiquidityTransaction(OWNER)?.hash).toBe(hash);
      expect(readLiquidityTransaction(OWNER)?.status).toBe("pending");
    });
    const submitted = addLiquidity({ ...addParams(provider), onBroadcast });
    const assertion = expect(submitted).rejects.toBeInstanceOf(LiquidityPendingError);
    await vi.runAllTimersAsync();
    await assertion;
    const recorded = readLiquidityTransaction(OWNER)!;
    expect(onBroadcast).toHaveBeenCalledWith(recorded.hash);
    expect(recorded.status).toBe("pending");
    await expect(addLiquidity(addParams(provider))).rejects.toBeInstanceOf(LiquidityPendingError);
    expect(sent).toHaveLength(1);
    expect((await checkLiquidityTransaction(recorded, null)).row.status).toBe("pending");
    available = true;
    expect((await checkLiquidityTransaction(recorded, null)).row.status).toBe("confirmed");
  });

  it("reserves the action while the wallet is open and rejects a concurrent deposit", async () => {
    const { client } = fakeClient({ decimals: 18, getPair: POOL, getReserves: [10n, 10n, 0], allowance: maxUint256 });
    setLiquidityReadClient(client);
    let broadcast!: (hash: string) => void;
    const sent = vi.fn(() => new Promise<string>(resolve => { broadcast = resolve; }));
    const provider = { request: async ({ method }: { method: string }) =>
      method === "eth_chainId" ? TARGET_CHAIN.chainIdHex : sent() } as unknown as EIP1193Provider;
    const params = { provider, owner: OWNER, version: "v2" as const, poolAddress: POOL,
      tokenA: TOKEN_A, tokenB: TOKEN_B, amountA: "1", amountB: "1", useNativeEth: false };
    const first = addLiquidity(params);
    await vi.waitFor(() => expect(sent).toHaveBeenCalledTimes(1));
    await expect(addLiquidity(params)).rejects.toThrow(LIQUIDITY_BUSY_MESSAGE);
    broadcast(`0x${"34".repeat(32)}`);
    await first;
    expect(sent).toHaveBeenCalledTimes(1);
  });

  it("refuses the send when another tab holds the wallet reservation", async () => {
    // The in-page Set is empty here, so only the Web Lock stands between this
    // call and a second wallet prompt: navigator.locks hands back no lock when
    // another tab already holds it.
    const request = vi.fn(async (_name: string, _options: unknown, callback: (lock: null) => unknown) => callback(null));
    vi.stubGlobal("navigator", { locks: { request } });
    const { client, log } = fakeClient({ decimals: 18, getPair: POOL, getReserves: [10n, 10n, 0], allowance: maxUint256 });
    const { provider, sent } = fakeProvider(log);
    setLiquidityReadClient(client);
    await expect(addLiquidity(addParams(provider))).rejects.toThrow(LIQUIDITY_BUSY_MESSAGE);
    expect(request).toHaveBeenCalledWith(
      expect.stringContaining(OWNER.toLowerCase()),
      { ifAvailable: true },
      expect.any(Function),
    );
    expect(sent).toEqual([]);
  });
});

describe("checkLiquidityTransaction", () => {
  const HASH = `0x${"77".repeat(32)}` as const;
  const SENT_AT = 1_000_000_000_000;
  const MINUTE = 60_000;
  const pendingRow = (over: Partial<LiquidityTransaction> = {}): LiquidityTransaction => ({
    owner: OWNER.toLowerCase(),
    hash: HASH,
    chainId: 4663,
    submittedAt: SENT_AT,
    status: "pending",
    ...over,
  });

  const notFound = {
    receipt: (): never => {
      throw new TransactionReceiptNotFoundError({ hash: HASH });
    },
    tx: (): never => {
      throw new TransactionNotFoundError({ hash: HASH });
    },
  };
  const rpcDown = (): never => {
    throw new Error("HttpRequestError: 503");
  };
  const unmined = (nonce: number) => () => ({ hash: HASH, nonce, blockNumber: null });
  /** A current node: its head is the moment of the poll. */
  const currentHead = (now: number) => () => Math.floor(now / 1000);
  /**
   * When pendingRow() (no stored deadline, so the latest one it can have had)
   * becomes stuck: its deadline, plus the margin for a fast browser clock.
   */
  const STUCK_AT = SENT_AT + LIQUIDITY_DEADLINE_SECONDS * 1000 + LIQUIDITY_DEADLINE_MARGIN_MS;

  /**
   * The chain as the poll sees it. Each answer is a value or a thrower, so a test
   * can tell a definite "not found" (viem's named errors) from an RPC failure,
   * which must never count as evidence. Unstubbed reads answer "not found".
   */
  function chain(answers: {
    receipt?: () => unknown;
    tx?: () => unknown;
    count?: () => number;
    headSeconds?: () => number;
  }): string[] {
    const reads: string[] = [];
    const client = {
      async getTransactionReceipt() {
        reads.push("receipt");
        return (answers.receipt ?? notFound.receipt)();
      },
      async getTransaction() {
        reads.push("tx");
        return (answers.tx ?? notFound.tx)();
      },
      async getTransactionCount() {
        reads.push("count");
        if (!answers.count) throw new Error("unstubbed count");
        return answers.count();
      },
      async getBlock() {
        reads.push("head");
        if (!answers.headSeconds) throw new Error("unstubbed head");
        return { timestamp: BigInt(answers.headSeconds()) };
      },
    };
    setLiquidityReadClient(client as unknown as LiquidityReadClient);
    return reads;
  }

  it("ends the record with the receipt's verdict", async () => {
    chain({ receipt: () => ({ status: "success" }) });
    expect((await checkLiquidityTransaction(pendingRow(), null, SENT_AT)).row.status).toBe("confirmed");
    chain({ receipt: () => ({ status: "reverted" }) });
    expect((await checkLiquidityTransaction(pendingRow(), null, SENT_AT)).row.status).toBe("reverted");
  });

  it("never reads an RPC outage as evidence, however long it lasts", async () => {
    // The read RPC being down is the case this tracking exists for: a record
    // that unblocked on errors alone would re-enable a deposit that went through.
    const now = SENT_AT + 60 * MINUTE;
    const reads = chain({ receipt: rpcDown, tx: rpcDown, headSeconds: currentHead(now) });
    const result = await checkLiquidityTransaction(pendingRow(), null, now);
    expect(result.row.status).toBe("pending");
    expect(result.suspicion).toBeNull();
    expect(reads).toEqual(["receipt"]);
  });

  it("stores the nonce once a node returns the transaction", async () => {
    chain({ tx: unmined(7), count: () => 7 });
    const result = await checkLiquidityTransaction(pendingRow(), null, SENT_AT + MINUTE);
    expect(result.row).toMatchObject({ status: "pending", nonce: 7 });
    expect(result.suspicion).toBeNull();
  });

  it("ends a record as replaced only after the taken nonce has held for the hold time", async () => {
    // Mined nonce 8 > this transaction's 7: another transaction took the slot.
    chain({ count: () => 8 });
    const row = pendingRow({ nonce: 7 });
    const first = await checkLiquidityTransaction(row, null, SENT_AT + MINUTE);
    expect(first.row.status).toBe("pending");
    expect(first.suspicion).toEqual({ hash: HASH, kind: "replaced", since: SENT_AT + MINUTE });

    const early = await checkLiquidityTransaction(row, first.suspicion, SENT_AT + MINUTE + LIQUIDITY_VERDICT_HOLD_MS - 1);
    expect(early.row.status).toBe("pending");
    expect(early.suspicion).toBe(first.suspicion);

    const held = await checkLiquidityTransaction(row, first.suspicion, SENT_AT + MINUTE + LIQUIDITY_VERDICT_HOLD_MS);
    expect(held.row.status).toBe("replaced");
    expect(held.suspicion).toBeNull();
  });

  it("takes a receipt that turns up on the last look over the inference", async () => {
    let receipts = 0;
    chain({
      receipt: () => {
        receipts += 1;
        // The poll's first read misses it; the read just before ending the record finds it.
        if (receipts === 1) notFound.receipt();
        return { status: "success" };
      },
      count: () => 8,
    });
    const suspicion = { hash: HASH, kind: "replaced" as const, since: SENT_AT };
    const result = await checkLiquidityTransaction(pendingRow({ nonce: 7 }), suspicion, SENT_AT + LIQUIDITY_VERDICT_HOLD_MS);
    expect(receipts).toBe(2);
    expect(result.row.status).toBe("confirmed");
  });

  it("does not suspect a transaction the node reports as mined", async () => {
    // A receipt read that lands on a lagging node, beside a transaction read that
    // shows a block: the deposit went through, so nothing may unblock.
    chain({ tx: () => ({ hash: HASH, nonce: 7, blockNumber: 123n }), count: () => 8 });
    const suspicion = { hash: HASH, kind: "replaced" as const, since: SENT_AT };
    const result = await checkLiquidityTransaction(pendingRow({ nonce: 7 }), suspicion, SENT_AT + 5 * MINUTE);
    expect(result.row.status).toBe("pending");
    expect(result.suspicion).toBeNull();
  });

  it("drops a held suspicion once the nonce is seen not taken", async () => {
    chain({ count: () => 7 });
    const suspicion = { hash: HASH, kind: "replaced" as const, since: SENT_AT };
    const result = await checkLiquidityTransaction(pendingRow({ nonce: 7 }), suspicion, SENT_AT + 5 * MINUTE);
    expect(result.row.status).toBe("pending");
    expect(result.suspicion).toBeNull();
  });

  it("keeps a held suspicion when the nonce read fails, without ending the record", async () => {
    chain({ count: rpcDown });
    const suspicion = { hash: HASH, kind: "replaced" as const, since: SENT_AT };
    const result = await checkLiquidityTransaction(pendingRow({ nonce: 7 }), suspicion, SENT_AT + 5 * MINUTE);
    expect(result.row.status).toBe("pending");
    expect(result.suspicion).toBe(suspicion);
  });

  it("waits the full stuck time before it suspects a hash nobody has seen", async () => {
    for (const now of [SENT_AT + LIQUIDITY_STUCK_AFTER_MS - 1, STUCK_AT - 1]) {
      const reads = chain({ headSeconds: currentHead(now) });
      const result = await checkLiquidityTransaction(pendingRow(), null, now);
      expect(result.row.status).toBe("pending");
      expect(result.suspicion).toBeNull();
      expect(reads).not.toContain("head");
    }
  });

  it("keeps a deposit pending while its own deadline still lets it go through", async () => {
    // A real v2 deposit through the module, with an unlimited allowance standing,
    // whose receipt never shows up: the wallet holds it behind an earlier
    // transaction, so no node has it yet. Its calldata stays valid for 20 minutes.
    vi.useFakeTimers();
    vi.setSystemTime(SENT_AT);
    const { client, log } = fakeClient({
      decimals: 18, getPair: POOL, getReserves: [10n ** 21n, 10n ** 21n, 0], allowance: maxUint256,
    });
    client.getTransactionReceipt = (async () => notFound.receipt()) as unknown as LiquidityReadClient["getTransactionReceipt"];
    const { provider, sent } = fakeProvider(log);
    setLiquidityReadClient(client);
    const deposit = addLiquidity({
      provider, owner: OWNER, version: "v2", poolAddress: POOL, tokenA: TOKEN_A, tokenB: TOKEN_B,
      amountA: "1", amountB: "1", useNativeEth: false, approvalMode: "unlimited",
    });
    const handedOff = expect(deposit).rejects.toBeInstanceOf(LiquidityPendingError);
    await vi.runAllTimersAsync();
    await handedOff;
    vi.useRealTimers();
    const deadline = Number(decodeRouterCall(sent[0]).args[7] as bigint);
    expect(readLiquidityTransaction(OWNER)).toMatchObject({ status: "pending", submittedAt: SENT_AT, deadline });
    expect(deadline * 1000).toBe(SENT_AT + 20 * MINUTE);

    // A current node with no record of the hash. Ending the record ten minutes in
    // re-enabled Add, and with the allowance standing a second deposit went
    // through beside the first once the wallet sent it.
    let suspicion: LiquiditySuspicion | null = null;
    for (const at of [10 * MINUTE, 10 * MINUTE + LIQUIDITY_VERDICT_HOLD_MS, 15 * MINUTE, 20 * MINUTE + LIQUIDITY_VERDICT_HOLD_MS]) {
      chain({ headSeconds: currentHead(SENT_AT + at) });
      suspicion = await advanceLiquidityTransaction(OWNER, suspicion, SENT_AT + at);
      expect(readLiquidityTransaction(OWNER)?.status).toBe("pending");
    }
    expect(suspicion).toBeNull();

    // Past the deadline by this browser's clock and on the node's head, the
    // calldata can never go through, and the record ends as before.
    const stuckAt = deadline * 1000 + LIQUIDITY_DEADLINE_MARGIN_MS;
    chain({ headSeconds: currentHead(stuckAt) });
    suspicion = await advanceLiquidityTransaction(OWNER, suspicion, stuckAt);
    chain({ headSeconds: currentHead(stuckAt + LIQUIDITY_VERDICT_HOLD_MS) });
    await advanceLiquidityTransaction(OWNER, suspicion, stuckAt + LIQUIDITY_VERDICT_HOLD_MS);
    expect(readLiquidityTransaction(OWNER)?.status).toBe("dropped");
  });

  it("keeps a record with a known, unused nonce pending until its deadline has passed", async () => {
    // Nonce 7 is still free (the count is 7), so the hash can still be mined.
    const row = pendingRow({ nonce: 7, deadline: SENT_AT / 1000 + LIQUIDITY_DEADLINE_SECONDS });
    let suspicion: LiquiditySuspicion | null = null;
    for (const at of [SENT_AT + 10 * MINUTE, SENT_AT + 10 * MINUTE + LIQUIDITY_VERDICT_HOLD_MS]) {
      chain({ count: () => 7, headSeconds: currentHead(at) });
      const result = await checkLiquidityTransaction(row, suspicion, at);
      expect(result.row.status).toBe("pending");
      suspicion = result.suspicion;
    }
    expect(suspicion).toBeNull();
    // Past the deadline the router refuses the calldata whatever the nonce, so
    // the free slot no longer means it can go through.
    chain({ count: () => 7, headSeconds: currentHead(STUCK_AT) });
    const first = await checkLiquidityTransaction(row, null, STUCK_AT);
    chain({ count: () => 7, headSeconds: currentHead(STUCK_AT + LIQUIDITY_VERDICT_HOLD_MS) });
    expect((await checkLiquidityTransaction(row, first.suspicion, STUCK_AT + LIQUIDITY_VERDICT_HOLD_MS)).row.status)
      .toBe("dropped");
  });

  it("never drops a mined hash on a stalled node, whatever the browser clock says", async () => {
    // The browser clock runs five minutes slow, so the record dates the send five
    // minutes early, and the read node stalled a minute before the real send: it
    // has not reached the block the deposit went into. Measured against the
    // browser clock, its head looked past the send.
    const realSend = SENT_AT;
    const browserSend = realSend - 5 * MINUTE;
    const row = pendingRow({ submittedAt: browserSend, deadline: browserSend / 1000 + LIQUIDITY_DEADLINE_SECONDS });
    const frozenHead = () => Math.floor((realSend - MINUTE) / 1000);
    let suspicion: LiquiditySuspicion | null = null;
    for (const minutes of [10, 10.5, 30, 60, 24 * 60]) {
      chain({ headSeconds: frozenHead });
      const result = await checkLiquidityTransaction(row, suspicion, browserSend + minutes * MINUTE);
      expect(result.row.status).toBe("pending");
      suspicion = result.suspicion;
    }
    expect(suspicion).toBeNull();
  });

  it("ends a record as dropped once a current node has held no record of it for the hold time", async () => {
    const at = STUCK_AT;
    chain({ headSeconds: currentHead(at) });
    const first = await checkLiquidityTransaction(pendingRow(), null, at);
    expect(first.row.status).toBe("pending");
    expect(first.suspicion).toMatchObject({ kind: "dropped", since: at });

    chain({ headSeconds: currentHead(at + LIQUIDITY_VERDICT_HOLD_MS) });
    const held = await checkLiquidityTransaction(pendingRow(), first.suspicion, at + LIQUIDITY_VERDICT_HOLD_MS);
    expect(held.row.status).toBe("dropped");
  });

  it("never drops a hash on the word of a stalled node", async () => {
    // A node whose head stopped before the send (plus the margin) has simply not
    // reached the transaction yet; its "not found" proves nothing.
    const at = SENT_AT + 60 * MINUTE;
    chain({ headSeconds: () => Math.floor((SENT_AT + LIQUIDITY_DROPPED_HEAD_MARGIN_MS - 1000) / 1000) });
    const suspicion = { hash: HASH, kind: "dropped" as const, since: SENT_AT + LIQUIDITY_STUCK_AFTER_MS };
    const result = await checkLiquidityTransaction(pendingRow(), suspicion, at);
    expect(result.row.status).toBe("pending");
    // Not refuted either: the node may catch up and confirm the reading.
    expect(result.suspicion).toBe(suspicion);
  });

  it("never drops a hash when the transaction read fails rather than answering", async () => {
    const at = SENT_AT + 60 * MINUTE;
    const reads = chain({ tx: rpcDown, headSeconds: currentHead(at) });
    const result = await checkLiquidityTransaction(pendingRow(), null, at);
    expect(result.row.status).toBe("pending");
    expect(result.suspicion).toBeNull();
    expect(reads).not.toContain("head");
  });

  it("refutes a dropped suspicion once the transaction is found", async () => {
    chain({ tx: unmined(7), count: () => 7 });
    const suspicion = { hash: HASH, kind: "dropped" as const, since: SENT_AT + LIQUIDITY_STUCK_AFTER_MS };
    const result = await checkLiquidityTransaction(pendingRow(), suspicion, SENT_AT + 60 * MINUTE);
    expect(result.row).toMatchObject({ status: "pending", nonce: 7 });
    expect(result.suspicion).toBeNull();
  });

  describe("advanceLiquidityTransaction", () => {
    it("stores the poll's verdict while the record is still pending", async () => {
      writeLiquidityTransaction(pendingRow());
      chain({ receipt: () => ({ status: "success" }) });
      await advanceLiquidityTransaction(OWNER, null, SENT_AT);
      expect(readLiquidityTransaction(OWNER)?.status).toBe("confirmed");
    });

    it("never overwrites an ending another tab stored while the reads were out", async () => {
      writeLiquidityTransaction(pendingRow());
      chain({
        receipt: () => {
          // Another tab's receipt lands mid-read; this poll's answer is older.
          writeLiquidityTransaction(pendingRow({ status: "reverted" }));
          notFound.receipt();
        },
        tx: unmined(7),
        count: () => 7,
      });
      await advanceLiquidityTransaction(OWNER, null, SENT_AT + MINUTE);
      expect(readLiquidityTransaction(OWNER)).toMatchObject({ status: "reverted" });
      expect(readLiquidityTransaction(OWNER)?.nonce).toBeUndefined();
    });

    it("lets a receipt replace an ending another tab only inferred while the reads were out", async () => {
      writeLiquidityTransaction(pendingRow());
      chain({
        receipt: () => {
          // The user clears the record in another tab mid-read, but the chain
          // has the receipt: the truth wins, as the cross-tab merge rule says.
          writeLiquidityTransaction(pendingRow({ status: "cleared" }));
          return { status: "success" };
        },
      });
      await advanceLiquidityTransaction(OWNER, null, SENT_AT + LIQUIDITY_STUCK_AFTER_MS);
      expect(readLiquidityTransaction(OWNER)?.status).toBe("confirmed");
    });

    it("leaves an ended record alone and carries no suspicion", async () => {
      writeLiquidityTransaction(pendingRow({ status: "confirmed" }));
      const reads = chain({});
      const suspicion = { hash: HASH, kind: "replaced" as const, since: SENT_AT };
      expect(await advanceLiquidityTransaction(OWNER, suspicion, SENT_AT)).toBeNull();
      expect(reads).toEqual([]);
    });
  });

  it("ignores a suspicion held for a different hash", async () => {
    chain({ count: () => 8 });
    const other = { hash: `0x${"88".repeat(32)}` as const, kind: "replaced" as const, since: SENT_AT };
    const result = await checkLiquidityTransaction(pendingRow({ nonce: 7 }), other, SENT_AT + 5 * MINUTE);
    expect(result.row.status).toBe("pending");
    expect(result.suspicion).toEqual({ hash: HASH, kind: "replaced", since: SENT_AT + 5 * MINUTE });
  });
});

