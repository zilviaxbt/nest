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
  isLiquidityTransactionStuck,
  isMoreSettled,
  LIQUIDITY_DEADLINE_SECONDS,
  liquidityDeadlineMs,
  LiquidityPendingError,
  readLiquidityTransaction,
  writeLiquidityTransaction,
  withLiquiditySubmissionLock,
  type LiquidityTransaction,
} from "./pending";

const MAX_UINT128 = (1n << 128n) - 1n;

/**
 * The chain reads this module performs. Narrower than PublicClient on purpose: it
 * is the whole surface a caller has to stand in for, which is what makes the
 * fund-moving logic here testable.
 */
export type LiquidityReadClient = Pick<
  PublicClient,
  | "readContract"
  | "simulateContract"
  | "getTransactionReceipt"
  | "getTransaction"
  | "getTransactionCount"
  | "getBlock"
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

/**
 * How long a "replaced" or "dropped" reading has to hold, poll after poll, before
 * it ends a record. One reading is not enough behind a load-balanced RPC: a
 * receipt read that lands on a lagging node while the nonce read lands on a
 * current one looks exactly like a replacement, and ending the record on that
 * would re-enable the button for a deposit that in fact went through.
 */
export const LIQUIDITY_VERDICT_HOLD_MS = 30_000;

/** A "replaced" or "dropped" reading of one hash, and when it was first made. */
export type LiquiditySuspicion = {
  hash: `0x${string}`;
  kind: "replaced" | "dropped";
  since: number;
};

type ReceiptRead =
  | { kind: "found"; status: "confirmed" | "reverted" }
  | { kind: "missing" }
  | { kind: "unknown" };

/**
 * A node's "not found" means something only once its head is past the moment the
 * transaction was sent. A stalled or lagging read node (this chain's recurring
 * incident) answers "not found" for a transaction it simply has not reached, so
 * "dropped" also requires the node's latest block to be this much newer than the
 * submission. That comparison is against this browser's clock, so the anchor that
 * holds whatever the clock says is the other one: the node's head must also be
 * past the transaction's own deadline (see checkLiquidityTransaction).
 */
export const LIQUIDITY_DROPPED_HEAD_MARGIN_MS = 2 * 60_000;

/** viem raises a named error for an answer of null; anything else is an RPC failure. */
function isNamedError(error: unknown, name: string): boolean {
  return (error as { name?: unknown } | null)?.name === name;
}

/** True when the node's head is at or past `at` (ms); null when it cannot say. */
async function headIsPast(client: LiquidityReadClient, at: number): Promise<boolean | null> {
  try {
    const head = await client.getBlock({ blockTag: "latest" });
    return Number(head.timestamp) * 1000 >= at;
  } catch {
    return null;
  }
}

async function readReceipt(client: LiquidityReadClient, hash: `0x${string}`): Promise<ReceiptRead> {
  try {
    const receipt = await client.getTransactionReceipt({ hash });
    return { kind: "found", status: receipt.status === "reverted" ? "reverted" : "confirmed" };
  } catch (error) {
    return isNamedError(error, "TransactionReceiptNotFoundError") ? { kind: "missing" } : { kind: "unknown" };
  }
}

/**
 * One poll of a broadcast that was still pending when its receipt wait ran out.
 *
 * A receipt ends the record as confirmed or reverted. Without one, two kinds of
 * evidence can end it, and only from definite answers: an RPC error proves
 * nothing, so an outage of the read RPC (the very case this tracking exists for)
 * keeps the record pending however long it lasts.
 *
 *  - "replaced": the wallet's mined nonce has passed this transaction's own, so
 *    another transaction took its slot and this one can never be mined. That is
 *    what a wallet's speed-up or cancel does. The nonce is read off the
 *    transaction itself, so it is only known once a node has returned it.
 *  - "dropped": the node still has no record of the hash once the record is stuck
 *    (isLiquidityTransactionStuck), while its own head is past both the send time
 *    (see LIQUIDITY_DROPPED_HEAD_MARGIN_MS) and the transaction's own deadline.
 *    Past the deadline the router or position manager refuses the calldata in any
 *    later block, so the original can no longer go through whoever still holds
 *    it, and a node at that head has seen every block it could have gone through
 *    in. That check is chain time against the calldata's own value, so neither a
 *    slow browser clock nor a stalled node can end a record early. On this chain
 *    it is likely the usual way a speed-up or cancel ends a record: Nitro nodes
 *    forward transactions to the sequencer instead of keeping a public mempool,
 *    so an unmined transaction, and with it its nonce, is rarely visible.
 *
 * Either reading must hold for LIQUIDITY_VERDICT_HOLD_MS, and the receipt is read
 * once more just before the record ends. The caller keeps `suspicion` between
 * polls; a poll that refutes it (the nonce not yet passed, the transaction found)
 * resets it.
 */
export async function checkLiquidityTransaction(
  row: LiquidityTransaction,
  suspicion: LiquiditySuspicion | null,
  now = Date.now(),
): Promise<{ row: LiquidityTransaction; suspicion: LiquiditySuspicion | null }> {
  const client = publicClient();
  const held = suspicion?.hash === row.hash ? suspicion : null;

  const receipt = await readReceipt(client, row.hash);
  if (receipt.kind === "found") return { row: { ...row, status: receipt.status }, suspicion: null };
  if (receipt.kind === "unknown") return { row, suspicion: held };

  let next = row;
  let found: boolean | null = null;
  try {
    const tx = await client.getTransaction({ hash: row.hash });
    // Already mined: the receipt read just missed it, and the next poll finds it.
    if (tx.blockNumber != null) return { row, suspicion: null };
    found = true;
    if (next.nonce === undefined && Number.isSafeInteger(tx.nonce) && tx.nonce >= 0) {
      next = { ...row, nonce: tx.nonce };
    }
  } catch (error) {
    if (isNamedError(error, "TransactionNotFoundError")) found = false;
  }

  let nonceTaken: boolean | null = null;
  if (next.nonce !== undefined) {
    try {
      const mined = await client.getTransactionCount({ address: row.owner as Address, blockTag: "latest" });
      nonceTaken = mined > next.nonce;
    } catch { /* unknown: neither evidence nor refutation */ }
  }

  let kind: LiquiditySuspicion["kind"] | null = nonceTaken === true ? "replaced" : null;
  if (
    !kind &&
    found === false &&
    isLiquidityTransactionStuck(row, now) &&
    // A head second past the deadline: the contracts accept it while
    // block.timestamp <= deadline.
    (await headIsPast(
      client,
      Math.max(row.submittedAt + LIQUIDITY_DROPPED_HEAD_MARGIN_MS, liquidityDeadlineMs(row) + 1000),
    )) === true
  ) {
    kind = "dropped";
  }

  if (!kind) {
    const refuted =
      (held?.kind === "replaced" && nonceTaken === false) || (held?.kind === "dropped" && found === true);
    return { row: next, suspicion: refuted ? null : held };
  }
  if (!held || held.kind !== kind) {
    return { row: next, suspicion: { hash: row.hash, kind, since: now } };
  }
  if (now - held.since < LIQUIDITY_VERDICT_HOLD_MS) return { row: next, suspicion: held };

  // A receipt that turned up after all wins over the inference.
  const last = await readReceipt(client, row.hash);
  if (last.kind === "found") return { row: { ...next, status: last.status }, suspicion: null };
  if (last.kind === "unknown") return { row: next, suspicion: held };
  return { row: { ...next, status: kind }, suspicion: null };
}

/**
 * Checks the owner's pending record once and stores what the check learned.
 * Returns the suspicion to carry into the next poll.
 *
 * The record is re-read before the write: another tab may have ended it, or a
 * newer send replaced it, while this check's reads were out. A stale answer must
 * not overwrite either, with one exception that follows the cross-tab merge rule:
 * a receipt still outranks an ending that was only inferred (replaced, dropped,
 * cleared by hand) for the same hash.
 */
export async function advanceLiquidityTransaction(
  owner: string,
  suspicion: LiquiditySuspicion | null,
  now = Date.now(),
): Promise<LiquiditySuspicion | null> {
  const row = readLiquidityTransaction(owner);
  if (row?.status !== "pending") return null;
  const result = await checkLiquidityTransaction(row, suspicion, now);
  if (result.row !== row) {
    const current = readLiquidityTransaction(owner);
    if (
      current?.hash === row.hash &&
      (current.status === "pending" || isMoreSettled(result.row.status, current.status))
    ) {
      writeLiquidityTransaction(result.row);
    }
  }
  return result.suspicion;
}

/** The deadline for calldata built now, in unix seconds; it goes into the calldata and onto the record. */
function liquidityDeadline(): bigint {
  return BigInt(Math.floor(Date.now() / 1000) + LIQUIDITY_DEADLINE_SECONDS);
}

async function submitLiquidityTransaction(
  provider: EIP1193Provider,
  owner: Address,
  to: Address,
  data: `0x${string}`,
  /** The deadline encoded in `data`, recorded so tracking knows when it can no longer go through. */
  deadline: bigint,
  value?: bigint,
  onBroadcast?: (hash: `0x${string}`) => void,
): Promise<`0x${string}`> {
  return withLiquiditySubmissionLock(owner, async () => {
    const hash = await sendTx(provider, owner, to, data, value);
    const row = {
      owner, hash, chainId: RH_CHAIN_ID, submittedAt: Date.now(), status: "pending" as const,
      deadline: Number(deadline),
    };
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
 * can stand in for it either: DefiPoolDto.fee is the tier the indexer recorded,
 * null until it has one, and the pool a mint lands in must not rest on indexed
 * data. The "Manage" entry points use the indexed tier only to choose which pool
 * to open (poolForPosition); a mint reads it here before every send.
 *
 * Callers that only want to LABEL a pool may catch this and fall back; callers
 * that are about to move funds must not.
 */
export async function readPoolFee(poolAddress: Address): Promise<number> {
  let raw: unknown;
  try {
    raw = await publicClient().readContract({
      address: poolAddress,
      abi: V3_POOL_ABI,
      functionName: "fee",
    });
  } catch {
    // The house fail-closed message, not a raw viem dump in the modal.
    throw new Error(
      "Could not read this pool's fee tier, so nothing was submitted. Try again in a moment.",
    );
  }
  const fee = Number(raw);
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

  const deadline = liquidityDeadline();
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

    return submitLiquidityTransaction(provider, owner, V3_POSITION_MANAGER, data, deadline, value, params.onBroadcast);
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
    return submitLiquidityTransaction(provider, owner, V2_ROUTER, data, deadline, ethAmt, params.onBroadcast);
  }

  await ensureApproval(provider, owner, tokenA, V2_ROUTER, amtA, approvalMode);
  await ensureApproval(provider, owner, tokenB, V2_ROUTER, amtB, approvalMode);
  const data = encodeFunctionData({
    abi: V2_ROUTER_ABI,
    functionName: "addLiquidity",
    args: [tokenA, tokenB, amtA, amtB, amountAMin, amountBMin, owner, deadline],
  });
  return submitLiquidityTransaction(provider, owner, V2_ROUTER, data, deadline, undefined, params.onBroadcast);
}

/** A v3 withdrawal refused because the NFT does not belong to the selected pool. */
export const POSITION_POOL_MISMATCH_MESSAGE =
  "This position is in a different pool from the one selected, so nothing was submitted.";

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

  const position = await publicClient()
    .readContract({
      address: V3_POSITION_MANAGER, abi: NFPM_ABI, functionName: "positions", args: [tokenId],
    })
    .catch(() => {
      throw new Error(
        "Could not read this position, so nothing was submitted. Try again in a moment.",
      );
    });
  await assertPoolIdentity({
    version: "v3", poolAddress: params.poolAddress, tokenA: position[2], tokenB: position[3],
    fee: Number(position[4]), requireLiquidity: false,
    // Not "a DEX this app cannot route to": the NFT is simply in another pool,
    // usually another fee tier of the same pair.
    mismatchMessage: POSITION_POOL_MISMATCH_MESSAGE,
  });
  const deadline = liquidityDeadline();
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
  return submitLiquidityTransaction(provider, owner, V3_POSITION_MANAGER, data, deadline, undefined, params.onBroadcast);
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
  /** What to say when the factory resolves another pool (default UNSUPPORTED_DEX_MESSAGE). */
  mismatchMessage?: string;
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
    throw new Error(opts.mismatchMessage ?? UNSUPPORTED_DEX_MESSAGE);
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
  const deadline = liquidityDeadline();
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
    return submitLiquidityTransaction(provider, owner, V2_ROUTER, data, deadline, undefined, params.onBroadcast);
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
  return submitLiquidityTransaction(provider, owner, V2_ROUTER, data, deadline, undefined, params.onBroadcast);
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

/** Significant figures a displayed minimum keeps; whole-number digits are never cut. */
const MIN_DISPLAY_SIGNIFICANT = 6;

/**
 * The floor the router will enforce for `amount`, in the units the user typed.
 *
 * Display only — a deposit's real minimum is derived from on-chain decimals and a
 * withdrawal's from quoted reserves. It shares minBpsFor with them so the number
 * shown and the number enforced cannot drift apart in the direction that matters.
 *
 * The exact floor of an 18-decimal token can run to 18 fraction digits, so the
 * shown value is cut to about six significant figures. It is cut, never rounded,
 * so the floor shown is never above the floor enforced.
 */
export function minAmountDisplay(amount: string, slippageBps: number, decimals = 18): string {
  try {
    const raw = parseLiquidityAmount(amount, decimals);
    if (raw <= 0n) return "";
    const exact = formatUnits(minRawAmount(raw, minBpsFor(slippageBps)), decimals);
    return cutSignificant(exact, MIN_DISPLAY_SIGNIFICANT);
  } catch { return ""; }
}

/** Cuts a plain non-negative decimal to `digits` significant figures, rounding down. */
function cutSignificant(value: string, digits: number): string {
  const [whole, fraction = ""] = value.split(".");
  if (whole !== "0") {
    const kept = fraction.slice(0, Math.max(0, digits - whole.length)).replace(/0+$/, "");
    return kept ? `${whole}.${kept}` : whole;
  }
  const leadingZeros = fraction.length - fraction.replace(/^0+/, "").length;
  const kept = fraction.slice(0, leadingZeros + digits).replace(/0+$/, "");
  return kept ? `0.${kept}` : "0";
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
