/**
 * On-chain Uniswap V2/V3 liquidity helpers for Robinhood Chain.
 * Uses the wallet's EIP-1193 provider for writes; Nest RPC for reads.
 */

import {
  createPublicClient,
  encodeFunctionData,
  formatUnits,
  getAddress,
  http,
  maxUint256,
  parseUnits,
  type Address,
  type EIP1193Provider,
  type PublicClient,
} from "viem";
import { getRpcClient } from "@/swap/rpc/rpc-clients";
import { ROBINHOOD_CHAIN_ID } from "@/lib/swap/constants";
import { ensureTargetChain, TARGET_CHAIN } from "@/lib/wallet/chain";
import {
  ERC20_ABI,
  NFPM_ABI,
  V2_FACTORY_ABI,
  V2_PAIR_ABI,
  V2_ROUTER_ABI,
  V3_FACTORY_ABI,
  V3_POOL_ABI,
} from "./abis";
import {
  fullRangeTicks,
  RH_CHAIN_ID,
  UNSUPPORTED_DEX_MESSAGE,
  V2_FACTORY,
  V2_ROUTER,
  V3_FACTORY,
  V3_POSITION_MANAGER,
  WETH_ADDRESS,
} from "./constants";

import {
  assertNoPendingLiquidity,
  LiquidityPendingError,
  writeLiquidityTransaction,
  withLiquiditySubmissionLock,
} from "./pending";

const MAX_UINT128 = (1n << 128n) - 1n;

/**
 * The chain reads this module performs. Narrower than PublicClient on purpose: it
 * is the whole surface a caller has to stand in for, which is what makes the
 * fund-moving logic here testable.
 */
export type LiquidityReadClient = Pick<
  PublicClient,
  "readContract" | "simulateContract" | "getTransactionReceipt"
>;

let readClientOverride: LiquidityReadClient | null = null;

/**
 * Replaces the read client. Exists so the guards on this path — pool identity,
 * decimals, expected burn amounts — can be tested without a chain; every one of
 * them is a check that stands between a user and a wrong transaction, so "it was
 * untestable" is not an acceptable reason for them to be unverified.
 *
 * Pass null to restore the real client.
 */
export function setLiquidityReadClient(client: LiquidityReadClient | null): void {
  readClientOverride = client;
  decimalsCache.clear();
}

function publicClient(): LiquidityReadClient {
  if (readClientOverride) return readClientOverride;
  const existing = getRpcClient(ROBINHOOD_CHAIN_ID);
  if (existing) return existing;
  const url =
    process.env.NEXT_PUBLIC_RPC_URL ||
    "https://rpc.mainnet.chain.robinhood.com";
  return createPublicClient({ transport: http(url) }) as PublicClient;
}

/**
 * Slippage tolerance is a loss ceiling, so it needs its own ceiling: at 10000 bps
 * the minimum-out becomes 0 and the caller is back to accepting any price at all.
 */
export const MAX_SLIPPAGE_BPS = 5_000;

/** The tolerance every entry point applies unless a caller overrides it. */
export const DEFAULT_SLIPPAGE_BPS = 100;

export function minBpsFor(slippageBps: number): bigint {
  const clamped = Math.min(MAX_SLIPPAGE_BPS, Math.max(0, Math.floor(slippageBps)));
  return BigInt(10_000 - clamped);
}

function sortTokens(
  a: Address,
  b: Address
): { token0: Address; token1: Address; flipped: boolean } {
  const A = getAddress(a);
  const B = getAddress(b);
  if (A.toLowerCase() < B.toLowerCase()) {
    return { token0: A, token1: B, flipped: false };
  }
  return { token0: B, token1: A, flipped: true };
}

/**
 * Every address in ./constants is a Robinhood Chain deployment, but the chain the
 * wallet is switched to comes from NEXT_PUBLIC_CHAIN_ID. Those are configured
 * independently, so tie them together here: on another chain these addresses are
 * either unowned (value sent to them is gone) or somebody else's contract.
 */
function assertAddressesMatchTargetChain(): void {
  if (TARGET_CHAIN.chainId !== RH_CHAIN_ID) {
    throw new Error(
      `Liquidity actions are deployed on chain ${RH_CHAIN_ID}, but the app targets ` +
        `chain ${TARGET_CHAIN.chainId}. Refusing to send.`,
    );
  }
}

async function sendTx(
  provider: EIP1193Provider,
  from: Address,
  to: Address,
  data: `0x${string}`,
  value?: bigint
): Promise<`0x${string}`> {
  assertAddressesMatchTargetChain();
  await ensureTargetChain(provider);
  // Every `to` below is a chain-specific constant, so the chain has to be pinned
  // in the request as well: a compliant wallet rejects a mismatch rather than
  // broadcasting this calldata wherever it happens to be pointed.
  const params: Record<string, string> = {
    from,
    to,
    data,
    chainId: TARGET_CHAIN.chainIdHex,
  };
  if (value != null && value > 0n) params.value = `0x${value.toString(16)}`;
  return (await provider.request({
    method: "eth_sendTransaction",
    params: [params],
  } as never)) as `0x${string}`;
}

export async function liquidityTransactionStatus(hash: `0x${string}`): Promise<"pending" | "confirmed" | "reverted"> {
  const receipt = await publicClient().getTransactionReceipt({ hash }).catch(() => null);
  return receipt ? (receipt.status === "reverted" ? "reverted" : "confirmed") : "pending";
}

async function submitLiquidityTransaction(
  provider: EIP1193Provider,
  owner: Address,
  to: Address,
  data: `0x${string}`,
  value?: bigint,
  onBroadcast?: (hash: `0x${string}`) => void,
): Promise<`0x${string}`> {
  return withLiquiditySubmissionLock(owner, async () => {
    const hash = await sendTx(provider, owner, to, data, value);
    const row = { owner, hash, chainId: RH_CHAIN_ID, submittedAt: Date.now(), status: "pending" as const };
    writeLiquidityTransaction(row);
    try { onBroadcast?.(hash); } catch { /* Keep tracking the broadcast even if a UI callback fails. */ }
    try {
      await waitReceipt(hash);
      writeLiquidityTransaction({ ...row, status: "confirmed" });
    } catch (error) {
      if (error instanceof Error && error.message === "Transaction reverted") {
        writeLiquidityTransaction({ ...row, status: "reverted" });
        throw error;
      }
      throw new LiquidityPendingError(hash);
    }
    return hash;
  });
}

async function waitReceipt(
  hash: `0x${string}`,
  maxAttempts = 60
): Promise<void> {
  const client = publicClient();
  for (let i = 0; i < maxAttempts; i++) {
    const receipt = await client.getTransactionReceipt({ hash }).catch(() => null);
    if (receipt) {
      if (receipt.status === "reverted") {
        throw new Error("Transaction reverted");
      }
      return;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error("Timed out waiting for confirmation");
}

/**
 * How much of a token the router is allowed to pull.
 *
 * "exact" grants only what this transaction spends, so nothing is left standing
 * once it is mined. "unlimited" grants maxUint256 once and skips the approval on
 * every later deposit — cheaper, and the usual DEX default, but it is a standing
 * permission over the user's whole balance granted to an address they never saw.
 *
 * Exact is the default here because the cost of the alternative is invisible and
 * permanent while the cost of exact is one extra approval per deposit, which the
 * user can opt out of. See liquiditySpender / depositDisclosure for what the UI
 * has to show before either is signed.
 */
export type ApprovalMode = "exact" | "unlimited";

export const DEFAULT_APPROVAL_MODE: ApprovalMode = "exact";

async function approve(
  provider: EIP1193Provider,
  owner: Address,
  token: Address,
  spender: Address,
  amount: bigint
): Promise<void> {
  const data = encodeFunctionData({
    abi: ERC20_ABI,
    functionName: "approve",
    args: [spender, amount],
  });
  await waitReceipt(await sendTx(provider, owner, token, data));
}

async function ensureApproval(
  provider: EIP1193Provider,
  owner: Address,
  token: Address,
  spender: Address,
  amount: bigint,
  mode: ApprovalMode
): Promise<void> {
  if (token.toLowerCase() === WETH_ADDRESS.toLowerCase() && amount === 0n) return;
  const client = publicClient();
  const allowance = (await client.readContract({
    address: token,
    abi: ERC20_ABI,
    functionName: "allowance",
    args: [owner, spender],
  })) as bigint;
  if (allowance >= amount) return;
  // USDT and its clones revert on a non-zero -> non-zero approve. Exact approvals
  // leave dust behind whenever a router pulls less than it was offered — which the
  // v2 router does whenever it rebalances to the pool ratio — so a partial standing
  // allowance is the normal case here, not an exotic one.
  if (allowance > 0n) await approve(provider, owner, token, spender, 0n);
  await approve(
    provider,
    owner,
    token,
    spender,
    mode === "unlimited" ? maxUint256 : amount,
  );
}

/**
 * Reads a v3 pool's fee tier from the pool itself. Throws rather than guessing.
 *
 * For v3 the fee is not decoration — NFPM.mint resolves the target pool from
 * (token0, token1, fee), so this number selects where a deposit lands. It used to
 * fall back to 3000 on any read failure, which meant a failed RPC call could point
 * a deposit at the 0.30% pool instead of the one the user chose. Nothing indexed
 * can stand in for it either: the backend does not store a fee tier, so
 * DefiPoolDto.fee is a hardcoded 3000 for every pool.
 *
 * Callers that only want to LABEL a pool may catch this and fall back; callers
 * that are about to move funds must not.
 */
export async function readPoolFee(poolAddress: Address): Promise<number> {
  const fee = Number(
    await publicClient().readContract({
      address: poolAddress,
      abi: V3_POOL_ABI,
      functionName: "fee",
    }),
  );
  if (!Number.isInteger(fee) || fee <= 0) {
    throw new Error(`Pool ${poolAddress} reported an unusable fee tier (${fee}).`);
  }
  return fee;
}

export type V3Position = {
  tokenId: bigint;
  token0: Address;
  token1: Address;
  fee: number;
  tickLower: number;
  tickUpper: number;
  liquidity: bigint;
  tokensOwed0: bigint;
  tokensOwed1: bigint;
};

export async function fetchV3Positions(owner: Address): Promise<V3Position[]> {
  const client = publicClient();
  const bal = (await client.readContract({
    address: V3_POSITION_MANAGER,
    abi: NFPM_ABI,
    functionName: "balanceOf",
    args: [owner],
  })) as bigint;
  const out: V3Position[] = [];
  const n = Number(bal);
  for (let i = 0; i < n && i < 40; i++) {
    try {
      const tokenId = (await client.readContract({
        address: V3_POSITION_MANAGER,
        abi: NFPM_ABI,
        functionName: "tokenOfOwnerByIndex",
        args: [owner, BigInt(i)],
      })) as bigint;
      const pos = (await client.readContract({
        address: V3_POSITION_MANAGER,
        abi: NFPM_ABI,
        functionName: "positions",
        args: [tokenId],
      })) as readonly [
        bigint,
        Address,
        Address,
        Address,
        number,
        number,
        number,
        bigint,
        bigint,
        bigint,
        bigint,
        bigint,
      ];
      out.push({
        tokenId,
        token0: pos[2],
        token1: pos[3],
        fee: Number(pos[4]),
        tickLower: Number(pos[5]),
        tickUpper: Number(pos[6]),
        liquidity: pos[7],
        tokensOwed0: pos[10],
        tokensOwed1: pos[11],
      });
    } catch {
      /* skip */
    }
  }
  return out;
}

export async function fetchV2LpBalance(
  pair: Address,
  owner: Address
): Promise<bigint> {
  const client = publicClient();
  return (await client.readContract({
    address: pair,
    abi: V2_PAIR_ABI,
    functionName: "balanceOf",
    args: [owner],
  })) as bigint;
}

export type AddLiquidityParams = {
  provider: EIP1193Provider;
  owner: Address;
  version: "v2" | "v3";
  poolAddress: Address;
  tokenA: Address;
  tokenB: Address;
  /**
   * Decimals are deliberately NOT parameters. They are read from each token
   * on-chain, because an indexed value that is wrong for both sides scales the
   * deposit without tripping the slippage check. See tokenDecimals.
   */
  amountA: string;
  amountB: string;
  /** Slippage in bps (default DEFAULT_SLIPPAGE_BPS). */
  slippageBps?: number;
  /** Use native ETH for the WETH side when true. */
  useNativeEth?: boolean;
  /** How much the spender may pull (default DEFAULT_APPROVAL_MODE). */
  approvalMode?: ApprovalMode;
  /** Receives the hash immediately after the wallet broadcasts. */
  onBroadcast?: (hash: `0x${string}`) => void;
  /**
   * No `fee` either. For v3 it selects the target pool, so it is read back off
   * poolAddress rather than accepted from UI state. See readPoolFee.
   */
};

export async function addLiquidity(params: AddLiquidityParams): Promise<`0x${string}`> {
  const {
    provider,
    owner,
    version,
    tokenA,
    tokenB,
    amountA,
    amountB,
    slippageBps = DEFAULT_SLIPPAGE_BPS,
    useNativeEth = true,
    approvalMode = DEFAULT_APPROVAL_MODE,
  } = params;

  assertNoPendingLiquidity(owner);
  const [decimalsA, decimalsB] = await Promise.all([
    tokenDecimals(tokenA),
    tokenDecimals(tokenB),
  ]);
  const amtA = parseLiquidityAmount(amountA, decimalsA);
  const amtB = parseLiquidityAmount(amountB, decimalsB);
  if (amtA <= 0n || amtB <= 0n) throw new Error("Enter amounts for both tokens");

  const deadline = BigInt(Math.floor(Date.now() / 1000) + 1200);
  const minBps = minBpsFor(slippageBps);

  if (version === "v3") {
    // Derived from the selected pool, never from the caller: the fee IS the pool
    // selector for NFPM.mint, so reading it back off poolAddress is what makes the
    // mint land in the pool the user picked.
    const fee = await readPoolFee(params.poolAddress);
    await assertPoolIdentity({
      version,
      poolAddress: params.poolAddress,
      tokenA,
      tokenB,
      fee,
      requireLiquidity: true,
    });
    const { token0, token1, flipped } = sortTokens(tokenA, tokenB);
    const amount0Desired = flipped ? amtB : amtA;
    const amount1Desired = flipped ? amtA : amtB;
    const amount0Min = minRawAmount(amount0Desired, minBps);
    const amount1Min = minRawAmount(amount1Desired, minBps);
    const { tickLower, tickUpper } = fullRangeTicks(fee);

    const is0Weth = token0.toLowerCase() === WETH_ADDRESS.toLowerCase();
    const is1Weth = token1.toLowerCase() === WETH_ADDRESS.toLowerCase();
    const payEth = useNativeEth && (is0Weth || is1Weth);
    const ethValue = payEth
      ? is0Weth
        ? amount0Desired
        : amount1Desired
      : 0n;

    if (!(payEth && is0Weth)) {
      await ensureApproval(
        provider,
        owner,
        token0,
        V3_POSITION_MANAGER,
        amount0Desired,
        approvalMode,
      );
    }
    if (!(payEth && is1Weth)) {
      await ensureApproval(
        provider,
        owner,
        token1,
        V3_POSITION_MANAGER,
        amount1Desired,
        approvalMode,
      );
    }

    const mintData = encodeFunctionData({
      abi: NFPM_ABI,
      functionName: "mint",
      args: [
        {
          token0,
          token1,
          fee,
          tickLower,
          tickUpper,
          amount0Desired,
          amount1Desired,
          amount0Min,
          amount1Min,
          recipient: owner,
          deadline,
        },
      ],
    });

    let data = mintData;
    const value = ethValue;
    if (payEth) {
      const refundData = encodeFunctionData({
        abi: NFPM_ABI,
        functionName: "refundETH",
      });
      data = encodeFunctionData({
        abi: NFPM_ABI,
        functionName: "multicall",
        args: [[mintData, refundData]],
      });
    }

    return submitLiquidityTransaction(provider, owner, V3_POSITION_MANAGER, data, value, params.onBroadcast);
  }

  // V2
  await assertPoolIdentity({
    version,
    poolAddress: params.poolAddress,
    tokenA,
    tokenB,
    requireLiquidity: true,
  });

  const aIsWeth = tokenA.toLowerCase() === WETH_ADDRESS.toLowerCase();
  const bIsWeth = tokenB.toLowerCase() === WETH_ADDRESS.toLowerCase();
  const amountAMin = minRawAmount(amtA, minBps);
  const amountBMin = minRawAmount(amtB, minBps);

  if (useNativeEth && (aIsWeth || bIsWeth)) {
    const token = aIsWeth ? tokenB : tokenA;
    const tokenAmt = aIsWeth ? amtB : amtA;
    const tokenMin = aIsWeth ? amountBMin : amountAMin;
    const ethAmt = aIsWeth ? amtA : amtB;
    const ethMin = aIsWeth ? amountAMin : amountBMin;
    await ensureApproval(provider, owner, token, V2_ROUTER, tokenAmt, approvalMode);
    const data = encodeFunctionData({
      abi: V2_ROUTER_ABI,
      functionName: "addLiquidityETH",
      args: [token, tokenAmt, tokenMin, ethMin, owner, deadline],
    });
    return submitLiquidityTransaction(provider, owner, V2_ROUTER, data, ethAmt, params.onBroadcast);
  }

  await ensureApproval(provider, owner, tokenA, V2_ROUTER, amtA, approvalMode);
  await ensureApproval(provider, owner, tokenB, V2_ROUTER, amtB, approvalMode);
  const data = encodeFunctionData({
    abi: V2_ROUTER_ABI,
    functionName: "addLiquidity",
    args: [tokenA, tokenB, amtA, amtB, amountAMin, amountBMin, owner, deadline],
  });
  return submitLiquidityTransaction(provider, owner, V2_ROUTER, data, undefined, params.onBroadcast);
}

export type RemoveV3Params = {
  provider: EIP1193Provider;
  owner: Address;
  tokenId: bigint;
  poolAddress: Address;
  onBroadcast?: (hash: `0x${string}`) => void;
  liquidity: bigint;
  /** Percent of liquidity to remove 1–100. */
  percent?: number;
  /** Slippage in bps (default DEFAULT_SLIPPAGE_BPS). */
  slippageBps?: number;
};

export async function removeV3Liquidity(params: RemoveV3Params): Promise<`0x${string}`> {
  const {
    provider,
    owner,
    tokenId,
    liquidity,
    slippageBps = DEFAULT_SLIPPAGE_BPS,
  } = params;
  assertNoPendingLiquidity(owner);
  const pct = Math.min(100, Math.max(1, params.percent ?? 100));
  const liq =
    pct >= 100 ? liquidity : (liquidity * BigInt(pct)) / 100n;
  if (liq <= 0n) throw new Error("Nothing to remove");

  const position = await publicClient().readContract({
    address: V3_POSITION_MANAGER, abi: NFPM_ABI, functionName: "positions", args: [tokenId],
  });
  await assertPoolIdentity({
    version: "v3", poolAddress: params.poolAddress, tokenA: position[2], tokenB: position[3],
    fee: Number(position[4]), requireLiquidity: false,
  });
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 1200);
  const decreaseArgs = {
    tokenId,
    liquidity: liq,
    amount0Min: 0n,
    amount1Min: 0n,
    deadline,
  } as const;

  // What the burn returns depends on where the price sits inside the position's
  // range, which is not derivable without tick math — so ask the chain, then
  // require the real call to come within `slippageBps` of it. Simulating is also
  // what makes the minimums honest rather than a guess.
  //
  // This deliberately fails closed: a removal that cannot be quoted is refused
  // rather than sent with no price protection, since retrying is recoverable and
  // being sandwiched is not.
  let expected0: bigint;
  let expected1: bigint;
  try {
    const sim = await publicClient().simulateContract({
      address: V3_POSITION_MANAGER,
      abi: NFPM_ABI,
      functionName: "decreaseLiquidity",
      args: [decreaseArgs],
      account: owner,
    });
    [expected0, expected1] = sim.result as readonly [bigint, bigint];
  } catch {
    throw new Error(
      "Could not quote this withdrawal, so it was not submitted. Try again in a moment.",
    );
  }

  const minBps = minBpsFor(slippageBps);
  const decreaseData = encodeFunctionData({
    abi: NFPM_ABI,
    functionName: "decreaseLiquidity",
    args: [
      {
        ...decreaseArgs,
        amount0Min: minRawAmount(expected0, minBps),
        amount1Min: minRawAmount(expected1, minBps),
      },
    ],
  });
  const collectData = encodeFunctionData({
    abi: NFPM_ABI,
    functionName: "collect",
    args: [
      {
        tokenId,
        recipient: owner,
        amount0Max: MAX_UINT128,
        amount1Max: MAX_UINT128,
      },
    ],
  });
  const data = encodeFunctionData({
    abi: NFPM_ABI,
    functionName: "multicall",
    args: [[decreaseData, collectData]],
  });
  return submitLiquidityTransaction(provider, owner, V3_POSITION_MANAGER, data, undefined, params.onBroadcast);
}

export type RemoveV2Params = {
  provider: EIP1193Provider;
  owner: Address;
  pair: Address;
  tokenA: Address;
  tokenB: Address;
  liquidity: bigint;
  percent?: number;
  useNativeEth?: boolean;
  /** Slippage in bps (default DEFAULT_SLIPPAGE_BPS). */
  slippageBps?: number;
  /** How much LP the router may pull (default DEFAULT_APPROVAL_MODE). */
  approvalMode?: ApprovalMode;
  onBroadcast?: (hash: `0x${string}`) => void;
};

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

function sameAddress(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** ERC-20 decimals are immutable, so a hit is good for the life of the page. */
const decimalsCache = new Map<string, number>();

/**
 * Reads a token's decimals from the token itself.
 *
 * The scale factor between what a user typed and the raw amount a router pulls
 * must never come from indexed metadata. DefiPoolDto carries token0Decimals /
 * token1Decimals, but blockchain/adapters/dexscreener-indexer.ts reports 18 for
 * every pool it returns and the nest adapter falls back to 18 when the field is
 * missing — so a 6-decimal pair read as 18 would scale a deposit by 10^12. Both
 * sides being wrong by the same factor is the dangerous case: the desired amounts
 * and the slippage minimums inflate together, the pool ratio still matches, and
 * the transaction succeeds.
 */
export async function tokenDecimals(token: Address): Promise<number> {
  const key = token.toLowerCase();
  const cached = decimalsCache.get(key);
  if (cached != null) return cached;

  let decimals: number;
  try {
    decimals = Number(
      await publicClient().readContract({
        address: token,
        abi: ERC20_ABI,
        functionName: "decimals",
      }),
    );
  } catch {
    throw new Error(
      `Could not read decimals for ${token}, so the amount could not be scaled safely. ` +
        "Try again in a moment.",
    );
  }

  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) {
    throw new Error(`Token ${token} reported an unusable decimals value (${decimals}).`);
  }
  decimalsCache.set(key, decimals);
  return decimals;
}

/**
 * Proves that the pool the user selected is the pool their funds will reach.
 *
 * Both routers resolve the target pool from the token pair themselves — the v2
 * router through its own immutable factory, and NFPM.mint from
 * (token0, token1, fee) — so neither takes the pool address the UI displayed.
 * Nothing previously reconciled the two, and three things make them diverge:
 *
 *  - The chain runs more than one v2 factory (backend/.env configures two), and
 *    `pairVersion` labels anything that is not the known v3 factory as "v2", so a
 *    second-DEX pool routes to this one hardcoded router.
 *  - `UniswapV2Router02._addLiquidity` CREATES the pair when the factory has none,
 *    and with zero reserves it accepts the desired amounts verbatim — so the
 *    slippage minimums are trivially satisfied and the depositor silently becomes
 *    the sole LP of a fresh pool priced at whatever they typed.
 *  - For v3 the `fee` argument is the pool selector, and it arrives from UI state
 *    that falls back to 3000 whenever the on-chain read fails.
 *
 * Checking the factory field on the pool DTO would not be enough: the dexscreener
 * adapter reports `factory: ""` for every pool. So ask the factory instead.
 */
export async function assertPoolIdentity(opts: {
  version: "v2" | "v3";
  poolAddress: Address;
  tokenA: Address;
  tokenB: Address;
  fee?: number;
  /** Adds require an existing, funded pool; withdrawals only require identity. */
  requireLiquidity: boolean;
}): Promise<void> {
  const client = publicClient();
  const { token0, token1 } = sortTokens(opts.tokenA, opts.tokenB);

  // A read failure here must not surface as a raw viem dump in the modal. Failing
  // closed is right; failing closed unreadably and with no retry hint is not,
  // because before this check existed the same RPC hiccup did not block the flow.
  let resolved: Address;
  try {
    resolved = (
      opts.version === "v3"
        ? await client.readContract({
            address: V3_FACTORY,
            abi: V3_FACTORY_ABI,
            functionName: "getPool",
            args: [token0, token1, opts.fee ?? 0],
          })
        : await client.readContract({
            address: V2_FACTORY,
            abi: V2_FACTORY_ABI,
            functionName: "getPair",
            args: [token0, token1],
          })
    ) as Address;
  } catch {
    throw new Error(
      "Could not confirm which pool this is, so nothing was submitted. Try again in a moment.",
    );
  }

  if (sameAddress(resolved, ZERO_ADDRESS)) {
    throw new Error(
      "No pool exists for this pair on the supported DEX. Adding liquidity here " +
        "would create a new pool and set its starting price, which this app does not do.",
    );
  }
  if (!sameAddress(resolved, opts.poolAddress)) {
    throw new Error(UNSUPPORTED_DEX_MESSAGE);
  }
  if (opts.requireLiquidity && opts.version === "v2") {
    let reserves: readonly [bigint, bigint, number];
    try {
      reserves = (await client.readContract({
        address: opts.poolAddress,
        abi: V2_PAIR_ABI,
        functionName: "getReserves",
      })) as readonly [bigint, bigint, number];
    } catch {
      throw new Error(
        "Could not read this pool's reserves, so nothing was submitted. Try again in a moment.",
      );
    }
    if (reserves[0] <= 0n || reserves[1] <= 0n) {
      throw new Error("This pool has no liquidity, so there is no price to deposit at.");
    }
  }
}

/**
 * What burning `liq` LP would return at the pair's current reserves, keyed to the
 * pair's own token0/token1 ordering.
 *
 * A burn pays out a share of reserves as they are at execution time, so a burn with
 * no minimum can be sandwiched: skew the reserves, let the burn pay out mostly the
 * skewed side, then restore. Quoting the expected amounts here is what lets the
 * router reject that.
 */
export async function expectedV2Burn(
  pair: Address,
  liq: bigint
): Promise<{ token0: Address; amount0: bigint; amount1: bigint }> {
  const client = publicClient();
  const [reserves, supply, token0] = await Promise.all([
    client.readContract({ address: pair, abi: V2_PAIR_ABI, functionName: "getReserves" }),
    client.readContract({ address: pair, abi: V2_PAIR_ABI, functionName: "totalSupply" }),
    client.readContract({ address: pair, abi: V2_PAIR_ABI, functionName: "token0" }),
  ]);
  const [reserve0, reserve1] = reserves as readonly [bigint, bigint, number];
  const totalSupply = supply as bigint;
  if (totalSupply <= 0n) throw new Error("Pool has no liquidity");
  return {
    token0: getAddress(token0 as Address),
    amount0: (reserve0 * liq) / totalSupply,
    amount1: (reserve1 * liq) / totalSupply,
  };
}

export async function removeV2Liquidity(params: RemoveV2Params): Promise<`0x${string}`> {
  const {
    provider,
    owner,
    pair,
    tokenA,
    tokenB,
    useNativeEth = true,
    slippageBps = DEFAULT_SLIPPAGE_BPS,
    approvalMode = DEFAULT_APPROVAL_MODE,
  } = params;
  assertNoPendingLiquidity(owner);
  const pct = Math.min(100, Math.max(1, params.percent ?? 100));
  const liq =
    pct >= 100
      ? params.liquidity
      : (params.liquidity * BigInt(pct)) / 100n;
  if (liq <= 0n) throw new Error("Nothing to remove");

  // Withdrawals route through the same router, so the same mismatch applies: the
  // router would resolve a different pair and the transfer would revert after the
  // LP approval had already been mined.
  await assertPoolIdentity({
    version: "v2",
    poolAddress: pair,
    tokenA,
    tokenB,
    requireLiquidity: false,
  });

  await ensureApproval(provider, owner, pair, V2_ROUTER, liq, approvalMode);
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 1200);
  const aIsWeth = tokenA.toLowerCase() === WETH_ADDRESS.toLowerCase();
  const bIsWeth = tokenB.toLowerCase() === WETH_ADDRESS.toLowerCase();

  const minBps = minBpsFor(slippageBps);
  const burn = await expectedV2Burn(pair, liq);
  const min0 = minRawAmount(burn.amount0, minBps);
  const min1 = minRawAmount(burn.amount1, minBps);

  if (useNativeEth && (aIsWeth || bIsWeth)) {
    const token = aIsWeth ? tokenB : tokenA;
    // removeLiquidityETH takes (amountTokenMin, amountETHMin); the ETH side is
    // whichever of the pair's slots holds WETH.
    const wethIsToken0 = burn.token0.toLowerCase() === WETH_ADDRESS.toLowerCase();
    const amountTokenMin = wethIsToken0 ? min1 : min0;
    const amountEthMin = wethIsToken0 ? min0 : min1;
    const data = encodeFunctionData({
      abi: V2_ROUTER_ABI,
      functionName: "removeLiquidityETH",
      args: [token, liq, amountTokenMin, amountEthMin, owner, deadline],
    });
    return submitLiquidityTransaction(provider, owner, V2_ROUTER, data, undefined, params.onBroadcast);
  }

  // removeLiquidity's minimums follow the (tokenA, tokenB) argument order, which
  // is not necessarily the pair's own ordering.
  const aIsToken0 = getAddress(tokenA).toLowerCase() === burn.token0.toLowerCase();
  const data = encodeFunctionData({
    abi: V2_ROUTER_ABI,
    functionName: "removeLiquidity",
    args: [
      tokenA,
      tokenB,
      liq,
      aIsToken0 ? min0 : min1,
      aIsToken0 ? min1 : min0,
      owner,
      deadline,
    ],
  });
  return submitLiquidityTransaction(provider, owner, V2_ROUTER, data, undefined, params.onBroadcast);
}

/**
 * Quote the other side from Nest reserves (human units).
 *
 * Pass `decimalsOut`, the receiving token's on-chain decimals, whenever it is
 * known: parseLiquidityAmount refuses more fraction digits than the token has, so
 * an untruncated quote ("0.25001234" for 6-decimal USDC) is one the deposit would
 * reject. The quote is cut, never rounded up, so it cannot ask for more than the
 * reserves imply.
 */
export function quoteOtherAmount(
  amountIn: string,
  reserveIn: number,
  reserveOut: number,
  decimalsOut?: number,
): string {
  const n = Number(amountIn);
  if (!(n > 0) || !(reserveIn > 0) || !(reserveOut > 0)) return "";
  const out = (n * reserveOut) / reserveIn;
  if (!Number.isFinite(out)) return "";
  const plain = plainDecimal(out);
  return decimalsOut == null ? plain : truncateDecimalAmount(plain, decimalsOut);
}

/** `out` as a plain decimal string; below 1e-6 toPrecision would write exponent form. */
function plainDecimal(out: number): string {
  if (out >= 1) return out.toFixed(6);
  if (out >= 0.0001) return out.toFixed(8);
  const [mantissa, exponentText] = out.toPrecision(8).split("e");
  if (!exponentText) return mantissa;
  const exponent = Number(exponentText);
  const digits = mantissa.replace(".", "");
  const decimalAt = (mantissa.indexOf(".") < 0 ? mantissa.length : mantissa.indexOf(".")) + exponent;
  return decimalAt <= 0
    ? `0.${"0".repeat(-decimalAt)}${digits}`
    : decimalAt >= digits.length
      ? digits + "0".repeat(decimalAt - digits.length)
      : `${digits.slice(0, decimalAt)}.${digits.slice(decimalAt)}`;
}

/**
 * Cuts a plain decimal string to at most `decimals` fraction digits, rounding
 * down, and drops trailing zeros. Returns "" when nothing nonzero is left, so a
 * quote too small for the token reads as no quote rather than as zero.
 */
export function truncateDecimalAmount(amount: string, decimals: number): string {
  if (!/^\d*\.?\d*$/.test(amount)) return amount;
  const [whole, fraction = ""] = amount.split(".");
  const kept = fraction.slice(0, Math.max(0, decimals)).replace(/0+$/, "");
  const integer = whole.replace(/^0+(?=\d)/, "") || "0";
  const result = kept ? `${integer}.${kept}` : integer;
  return /[1-9]/.test(result) ? result : "";
}

export function formatRaw(amount: bigint, decimals: number): string {
  const s = formatUnits(amount, decimals);
  const n = Number(s);
  if (!Number.isFinite(n)) return s;
  if (n >= 1) return n.toFixed(4);
  return n.toPrecision(4);
}

/** The contract that gets the allowance for a deposit, by pool version. */
export function liquiditySpender(version: "v2" | "v3"): {
  address: Address;
  name: string;
} {
  return version === "v3"
    ? { address: V3_POSITION_MANAGER, name: "Uniswap v3 position manager" }
    : { address: V2_ROUTER, name: "Uniswap v2 router" };
}

/**
 * The floor the router will enforce for `amount`, in the units the user typed.
 *
 * Display only — a deposit's real minimum is derived from on-chain decimals and a
 * withdrawal's from quoted reserves. It shares minBpsFor with them so the number
 * shown and the number enforced cannot drift apart in the direction that matters.
 */
/** Refuse extra precision rather than letting parseUnits round a deposit upward. */
export function parseLiquidityAmount(amount: string, decimals: number): bigint {
  const trimmed = amount.trim();
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(trimmed)) throw new Error("Enter a plain decimal amount");
  const fraction = (trimmed.split(".")[1] ?? "").replace(/0+$/, "");
  if (fraction.length > decimals) throw new Error(`This token supports at most ${decimals} decimal places`);
  return parseUnits(trimmed, decimals);
}

/** Round minimums upward: a positive desired/quoted amount never loses its floor. */
export function minRawAmount(amount: bigint, minBps: bigint): bigint {
  return (amount * minBps + 9_999n) / 10_000n;
}

export function minAmountDisplay(amount: string, slippageBps: number, decimals = 18): string {
  try {
    const raw = parseLiquidityAmount(amount, decimals);
    return raw > 0n ? formatUnits(minRawAmount(raw, minBpsFor(slippageBps)), decimals) : "";
  } catch { return ""; }
}

/** NFPM's factory resolves the fee-tier pool; token pair alone is insufficient. */
export function positionsForPool(positions: V3Position[], tokenA: string, tokenB: string, fee: number | null): V3Position[] {
  if (fee == null) return [];
  return positions.filter((p) => p.liquidity > 0n && p.fee === fee &&
    ((sameAddress(p.token0, tokenA) && sameAddress(p.token1, tokenB)) ||
     (sameAddress(p.token0, tokenB) && sameAddress(p.token1, tokenA))));
}

export type DisclosureRow = {
  label: string;
  value: string;
  /** Set when the value names a contract being granted an allowance. */
  address?: Address;
};

function slippageLabel(slippageBps: number): string {
  // Read back off minBpsFor so a clamped tolerance is shown as what will apply.
  return `${(10_000 - Number(minBpsFor(slippageBps))) / 100}%`;
}

/**
 * What a deposit commits the user to, as rows a surface can render verbatim.
 *
 * It lives beside the send path rather than in the components because it is a
 * description OF that path: the tolerance, the minimums it produces, and the
 * standing permission it asks for. Two surfaces show it, and neither should be
 * able to describe a transaction the module would not send.
 */
export function depositDisclosure(opts: {
  version: "v2" | "v3";
  symbolA: string;
  symbolB: string;
  amountA: string;
  amountB: string;
  decimalsA?: number;
  decimalsB?: number;
  slippageBps?: number;
  approvalMode?: ApprovalMode;
}): DisclosureRow[] {
  const slippageBps = opts.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
  const mode = opts.approvalMode ?? DEFAULT_APPROVAL_MODE;
  const spender = liquiditySpender(opts.version);
  const minA = minAmountDisplay(opts.amountA, slippageBps, opts.decimalsA);
  const minB = minAmountDisplay(opts.amountB, slippageBps, opts.decimalsB);
  return [
    { label: "Max slippage", value: slippageLabel(slippageBps) },
    {
      label: `Minimum ${opts.symbolA}`,
      value: minA ? `${minA} ${opts.symbolA}` : "—",
    },
    {
      label: `Minimum ${opts.symbolB}`,
      value: minB ? `${minB} ${opts.symbolB}` : "—",
    },
    { label: "Approving", value: spender.name, address: spender.address },
    {
      label: "Approval amount",
      value:
        mode === "unlimited"
          ? "Unlimited, until you revoke it"
          : "Only the amounts above",
    },
  ];
}

/**
 * What a withdrawal commits the user to. The minimums are not knowable here: a
 * burn pays out a share of reserves as they stand when it executes, so they are
 * quoted on chain at submission (expectedV2Burn / the v3 simulation) rather than
 * predicted from indexed values. Say that rather than show a stale guess.
 */
export function withdrawalDisclosure(opts: {
  version: "v2" | "v3";
  slippageBps?: number;
  approvalMode?: ApprovalMode;
  /** LP being burned, in display units. v2 only — a v3 position is an NFT. */
  lpAmount?: string;
}): DisclosureRow[] {
  const slippageBps = opts.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
  const mode = opts.approvalMode ?? DEFAULT_APPROVAL_MODE;
  const rows: DisclosureRow[] = [
    { label: "Max slippage", value: slippageLabel(slippageBps) },
    { label: "Minimum received", value: "Quoted on chain when you sign" },
  ];
  if (opts.version === "v3") {
    rows.push({ label: "Approving", value: "Not required — the NFT is already held" });
    return rows;
  }
  const spender = liquiditySpender("v2");
  rows.push({ label: "Approving", value: spender.name, address: spender.address });
  rows.push({
    label: "Approval amount",
    value:
      mode === "unlimited"
        ? "Unlimited LP, until you revoke it"
        : opts.lpAmount
          ? `${opts.lpAmount} LP`
          : "Only the LP being burned",
  });
  return rows;
}
