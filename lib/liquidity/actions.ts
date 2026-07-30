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
import { ensureTargetChain } from "@/lib/wallet/chain";
import {
  ERC20_ABI,
  NFPM_ABI,
  V2_PAIR_ABI,
  V2_ROUTER_ABI,
  V3_POOL_ABI,
} from "./abis";
import {
  fullRangeTicks,
  V2_ROUTER,
  V3_POSITION_MANAGER,
  WETH_ADDRESS,
} from "./constants";

const MAX_UINT128 = (1n << 128n) - 1n;

function publicClient(): PublicClient {
  const existing = getRpcClient(ROBINHOOD_CHAIN_ID);
  if (existing) return existing;
  const url =
    process.env.NEXT_PUBLIC_RPC_URL ||
    "https://rpc.mainnet.chain.robinhood.com";
  return createPublicClient({ transport: http(url) }) as PublicClient;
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

async function sendTx(
  provider: EIP1193Provider,
  from: Address,
  to: Address,
  data: `0x${string}`,
  value?: bigint
): Promise<`0x${string}`> {
  await ensureTargetChain(provider);
  const params: Record<string, string> = { from, to, data };
  if (value != null && value > 0n) params.value = `0x${value.toString(16)}`;
  return (await provider.request({
    method: "eth_sendTransaction",
    params: [params],
  } as never)) as `0x${string}`;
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

async function ensureApproval(
  provider: EIP1193Provider,
  owner: Address,
  token: Address,
  spender: Address,
  amount: bigint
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
  const data = encodeFunctionData({
    abi: ERC20_ABI,
    functionName: "approve",
    args: [spender, maxUint256],
  });
  const hash = await sendTx(provider, owner, token, data);
  await waitReceipt(hash);
}

export async function readPoolFee(poolAddress: Address): Promise<number> {
  const client = publicClient();
  try {
    const fee = (await client.readContract({
      address: poolAddress,
      abi: V3_POOL_ABI,
      functionName: "fee",
    })) as number;
    return Number(fee);
  } catch {
    return 3000;
  }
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
  decimalsA: number;
  decimalsB: number;
  amountA: string;
  amountB: string;
  /** Slippage in bps (default 100 = 1%). */
  slippageBps?: number;
  /** Use native ETH for the WETH side when true. */
  useNativeEth?: boolean;
  fee?: number;
};

export async function addLiquidity(params: AddLiquidityParams): Promise<`0x${string}`> {
  const {
    provider,
    owner,
    version,
    tokenA,
    tokenB,
    decimalsA,
    decimalsB,
    amountA,
    amountB,
    slippageBps = 100,
    useNativeEth = true,
  } = params;

  const amtA = parseUnits(amountA || "0", decimalsA);
  const amtB = parseUnits(amountB || "0", decimalsB);
  if (amtA <= 0n || amtB <= 0n) throw new Error("Enter amounts for both tokens");

  const deadline = BigInt(Math.floor(Date.now() / 1000) + 1200);
  const minBps = BigInt(10_000 - slippageBps);

  if (version === "v3") {
    const fee = params.fee ?? (await readPoolFee(params.poolAddress));
    const { token0, token1, flipped } = sortTokens(tokenA, tokenB);
    const amount0Desired = flipped ? amtB : amtA;
    const amount1Desired = flipped ? amtA : amtB;
    const amount0Min = (amount0Desired * minBps) / 10_000n;
    const amount1Min = (amount1Desired * minBps) / 10_000n;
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
      await ensureApproval(provider, owner, token0, V3_POSITION_MANAGER, amount0Desired);
    }
    if (!(payEth && is1Weth)) {
      await ensureApproval(provider, owner, token1, V3_POSITION_MANAGER, amount1Desired);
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
    let value = ethValue;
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

    const hash = await sendTx(provider, owner, V3_POSITION_MANAGER, data, value);
    await waitReceipt(hash);
    return hash;
  }

  // V2
  const aIsWeth = tokenA.toLowerCase() === WETH_ADDRESS.toLowerCase();
  const bIsWeth = tokenB.toLowerCase() === WETH_ADDRESS.toLowerCase();
  const amountAMin = (amtA * minBps) / 10_000n;
  const amountBMin = (amtB * minBps) / 10_000n;

  if (useNativeEth && (aIsWeth || bIsWeth)) {
    const token = aIsWeth ? tokenB : tokenA;
    const tokenAmt = aIsWeth ? amtB : amtA;
    const tokenMin = aIsWeth ? amountBMin : amountAMin;
    const ethAmt = aIsWeth ? amtA : amtB;
    const ethMin = aIsWeth ? amountAMin : amountBMin;
    await ensureApproval(provider, owner, token, V2_ROUTER, tokenAmt);
    const data = encodeFunctionData({
      abi: V2_ROUTER_ABI,
      functionName: "addLiquidityETH",
      args: [token, tokenAmt, tokenMin, ethMin, owner, deadline],
    });
    const hash = await sendTx(provider, owner, V2_ROUTER, data, ethAmt);
    await waitReceipt(hash);
    return hash;
  }

  await ensureApproval(provider, owner, tokenA, V2_ROUTER, amtA);
  await ensureApproval(provider, owner, tokenB, V2_ROUTER, amtB);
  const data = encodeFunctionData({
    abi: V2_ROUTER_ABI,
    functionName: "addLiquidity",
    args: [tokenA, tokenB, amtA, amtB, amountAMin, amountBMin, owner, deadline],
  });
  const hash = await sendTx(provider, owner, V2_ROUTER, data);
  await waitReceipt(hash);
  return hash;
}

export type RemoveV3Params = {
  provider: EIP1193Provider;
  owner: Address;
  tokenId: bigint;
  liquidity: bigint;
  /** Percent of liquidity to remove 1–100. */
  percent?: number;
};

export async function removeV3Liquidity(params: RemoveV3Params): Promise<`0x${string}`> {
  const { provider, owner, tokenId, liquidity } = params;
  const pct = Math.min(100, Math.max(1, params.percent ?? 100));
  const liq =
    pct >= 100 ? liquidity : (liquidity * BigInt(pct)) / 100n;
  if (liq <= 0n) throw new Error("Nothing to remove");

  const deadline = BigInt(Math.floor(Date.now() / 1000) + 1200);
  const decreaseData = encodeFunctionData({
    abi: NFPM_ABI,
    functionName: "decreaseLiquidity",
    args: [
      {
        tokenId,
        liquidity: liq,
        amount0Min: 0n,
        amount1Min: 0n,
        deadline,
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
  const hash = await sendTx(provider, owner, V3_POSITION_MANAGER, data);
  await waitReceipt(hash);
  return hash;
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
};

export async function removeV2Liquidity(params: RemoveV2Params): Promise<`0x${string}`> {
  const { provider, owner, pair, tokenA, tokenB, useNativeEth = true } = params;
  const pct = Math.min(100, Math.max(1, params.percent ?? 100));
  const liq =
    pct >= 100
      ? params.liquidity
      : (params.liquidity * BigInt(pct)) / 100n;
  if (liq <= 0n) throw new Error("Nothing to remove");

  await ensureApproval(provider, owner, pair, V2_ROUTER, liq);
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 1200);
  const aIsWeth = tokenA.toLowerCase() === WETH_ADDRESS.toLowerCase();
  const bIsWeth = tokenB.toLowerCase() === WETH_ADDRESS.toLowerCase();

  if (useNativeEth && (aIsWeth || bIsWeth)) {
    const token = aIsWeth ? tokenB : tokenA;
    const data = encodeFunctionData({
      abi: V2_ROUTER_ABI,
      functionName: "removeLiquidityETH",
      args: [token, liq, 0n, 0n, owner, deadline],
    });
    const hash = await sendTx(provider, owner, V2_ROUTER, data);
    await waitReceipt(hash);
    return hash;
  }

  const data = encodeFunctionData({
    abi: V2_ROUTER_ABI,
    functionName: "removeLiquidity",
    args: [tokenA, tokenB, liq, 0n, 0n, owner, deadline],
  });
  const hash = await sendTx(provider, owner, V2_ROUTER, data);
  await waitReceipt(hash);
  return hash;
}

/** Quote the other side from Nest reserves (human units). */
export function quoteOtherAmount(
  amountIn: string,
  reserveIn: number,
  reserveOut: number
): string {
  const n = Number(amountIn);
  if (!(n > 0) || !(reserveIn > 0) || !(reserveOut > 0)) return "";
  const out = (n * reserveOut) / reserveIn;
  if (!Number.isFinite(out)) return "";
  if (out >= 1) return out.toFixed(6);
  if (out >= 0.0001) return out.toFixed(8);
  return out.toPrecision(4);
}

export function formatRaw(amount: bigint, decimals: number): string {
  const s = formatUnits(amount, decimals);
  const n = Number(s);
  if (!Number.isFinite(n)) return s;
  if (n >= 1) return n.toFixed(4);
  return n.toPrecision(4);
}
