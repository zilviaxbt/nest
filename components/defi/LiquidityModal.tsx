"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Address } from "viem";
import { useLiquidityDecimals, useLiquidityTransaction } from "@/lib/liquidity/hooks";
import { LiquidityPendingError } from "@/lib/liquidity/pending";
import {
  clearsSentAmounts,
  LIQUIDITY_STATUS_COPY,
  liquidityStatusView,
  type LiquidityStatusView,
} from "@/lib/liquidity/status";
import { useWallet } from "@/lib/wallet/context";
import { WalletConnectModal } from "@/components/wallet/WalletConnectModal";
import type { DefiPoolDto } from "@/blockchain/interfaces/indexer-port";
import {
  addLiquidity,
  depositDisclosure,
  fetchV2LpBalance,
  fetchV3Positions,
  quoteOtherAmount,
  positionsForPool,
  readPoolFee,
  removeV2Liquidity,
  removeV3Liquidity,
  truncateDecimalAmount,
  withdrawalDisclosure,
  DEFAULT_SLIPPAGE_BPS,
  type ApprovalMode,
  type DisclosureRow,
  type V3Position,
  formatRaw,
} from "@/lib/liquidity/actions";
import {
  formatFeePercent,
  poolRoutingSupport,
  UNSUPPORTED_DEX_MESSAGE,
} from "@/lib/liquidity/constants";
import {
  useWalletBalances,
  type WalletHolding,
} from "@/lib/swap/hooks/useWalletBalances";
import {
  AmountBubble,
  TokenAvatar,
  TokenPickerSheet,
  findPoolsForPair,
  nextSelectedPool,
  nextSelectedPosition,
  norm,
  tokenFromPoolSide,
  tokensFromPools,
  withPools,
  type LpToken,
  type PickSide,
} from "./lp-shared";
import { EXPLORER_BASE } from "@/lib/explorer/links";

type Tab = "add" | "remove";

/**
 * What the next signature commits the user to, above the button that asks for it.
 *
 * The rows come from lib/liquidity/actions so they describe the transaction that
 * module will actually build. Shared with NewPositionFlow, which asks for the same
 * signature from a different surface.
 */
export function LiquidityDisclosure({
  rows,
  explorer,
  unlimited,
  onUnlimitedChange,
}: {
  rows: DisclosureRow[];
  explorer: string;
  /** Omit both to hide the choice, for an action that grants no allowance. */
  unlimited?: boolean;
  onUnlimitedChange?: (value: boolean) => void;
}) {
  if (rows.length === 0) return null;
  return (
    <div className="rounded border border-border/60 bg-muted/25 px-3.5 py-3">
      <div className="space-y-1.5">
        {rows.map((r) => (
          <div
            key={r.label}
            className="flex items-start justify-between gap-3 text-[12px]"
          >
            <span className="shrink-0 text-muted-foreground">{r.label}</span>
            {r.address ? (
              <a
                href={`${explorer}/address/${r.address}`}
                target="_blank"
                rel="noopener noreferrer"
                className="min-w-0 text-right text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
              >
                <span className="num">{r.value}</span>{" "}
                {/* Mono middle-ellipsis per the typography law. */}
                <span className="font-mono text-muted-foreground">
                  {r.address.slice(0, 6)}…{r.address.slice(-4)}
                </span>
              </a>
            ) : (
              <span className="num min-w-0 text-right text-foreground">{r.value}</span>
            )}
          </div>
        ))}
      </div>
      {onUnlimitedChange && (
        <label className="mt-2.5 flex cursor-pointer items-start gap-2 border-t border-border/40 pt-2.5 text-[11px] text-muted-foreground">
          <input
            type="checkbox"
            checked={Boolean(unlimited)}
            onChange={(e) => onUnlimitedChange(e.target.checked)}
            className="mt-0.5 h-3 w-3 shrink-0 accent-primary"
          />
          <span>
            Approve an unlimited amount instead, so later deposits skip this step.
            It stays granted until you revoke it.
          </span>
        </label>
      )}
    </div>
  );
}

/**
 * A read the action depends on failed: say which, and offer to read it again
 * rather than leave a button disabled with no reason given. Shared with
 * NewPositionFlow.
 */
export function LiquidityRetryLine({
  message,
  onRetry,
}: {
  message: string;
  onRetry: () => void;
}) {
  return (
    // Inline mono error per the input grammar — never a toast.
    <p className="break-words text-center font-mono text-[11px] text-destructive">
      {message}{" "}
      <button
        type="button"
        onClick={onRetry}
        className="text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        Retry
      </button>
    </p>
  );
}

/** Shown under a deposit while useLiquidityDecimals has failed. */
export const DECIMALS_FAILED_MESSAGE = "Could not read the token decimals.";

/**
 * The status line, error line and transaction link under a liquidity action, as
 * liquidityStatusView decided them. Shared with NewPositionFlow.
 */
export function LiquidityStatus({
  view,
  explorer,
  onClear,
}: {
  view: LiquidityStatusView;
  explorer: string;
  onClear: () => void;
}) {
  return (
    <>
      {view.message && (
        <p className="text-center text-[13px] text-success">
          {view.message}
          {view.canClear && (
            <>
              {" "}
              <button
                type="button"
                onClick={onClear}
                className="text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
              >
                Clear
              </button>
            </>
          )}
        </p>
      )}
      {view.error && (
        // Inline mono error per the input grammar — never a toast.
        <p className="break-words text-center font-mono text-[11px] text-destructive">
          {view.error}
        </p>
      )}
      {view.hash && (
        <a
          href={`${explorer}/tx/${view.hash}`}
          target="_blank"
          rel="noopener noreferrer"
          className="block text-center text-[13px] text-primary hover:underline"
        >
          View transaction ↗
        </a>
      )}
    </>
  );
}

export function LiquidityModal({
  pool: initialPool,
  pools,
  position,
  holdings: holdingsProp,
  holdingsLoading: holdingsLoadingProp,
  onClose,
}: {
  /** Prefill a pool to manage. */
  pool: DefiPoolDto;
  pools: DefiPoolDto[];
  /** The NFT "Manage" was clicked on; the Remove tab selects it once it is listed. */
  position?: bigint | null;
  /** Prefetched wallet holdings from the parent page (preferred). */
  holdings?: WalletHolding[];
  holdingsLoading?: boolean;
  onClose: () => void;
}) {
  const { address, isConnected, walletProvider } = useWallet();
  const { holdings: holdingsHook, loading: holdingsLoadingHook } =
    useWalletBalances(holdingsProp ? null : address);
  const holdings = holdingsProp ?? holdingsHook;
  const holdingsLoading = holdingsLoadingProp ?? holdingsLoadingHook;
  const catalog = useMemo(() => tokensFromPools(pools), [pools]);

  const [walletOpen, setWalletOpen] = useState(false);
  const [tab, setTab] = useState<Tab>("add");
  const [tokenA, setTokenA] = useState<LpToken | null>(
    tokenFromPoolSide(initialPool, 0)
  );
  const [tokenB, setTokenB] = useState<LpToken | null>(
    tokenFromPoolSide(initialPool, 1)
  );
  const [selectedPool, setSelectedPool] = useState<DefiPoolDto | null>(
    initialPool
  );
  const [pickSide, setPickSide] = useState<PickSide>(null);
  const [amount0, setAmount0] = useState("");
  const [amount1, setAmount1] = useState("");
  // Which amount holds an autoquote rather than what the user typed.
  const [quoted, setQuoted] = useState<"a" | "b" | null>(null);
  // Display only — the money path reads the tier off the pool itself. Null shows
  // as an em dash rather than claiming 0.30% for a pool that may charge otherwise.
  const [fee, setFee] = useState<number | null>(initialPool.fee);
  // The v3 fee read failed, so positions cannot be matched to the pool; Retry
  // bumps the attempt to read it again.
  const [feeFailed, setFeeFailed] = useState(false);
  const [feeAttempt, setFeeAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [txHash, setTxHash] = useState<string | null>(null);
  // The last action's receipt wait ran out and tracking took over its hash.
  const [handoff, setHandoff] = useState(false);
  const [positionsOwner, setPositionsOwner] = useState<string | null>(null);
  const [positions, setPositions] = useState<V3Position[]>([]);
  const [v2Lp, setV2Lp] = useState<bigint>(0n);
  const [removePct, setRemovePct] = useState(100);
  const [selectedPos, setSelectedPos] = useState<bigint | null>(null);
  const [unlimitedApproval, setUnlimitedApproval] = useState(false);
  // The deposit the typed amounts were last broadcast in (see clearsSentAmounts).
  const sentDeposit = useRef<string | null>(null);

  // The send in flight waits on its own receipt, so tracking polls only after.
  const tracking = useLiquidityTransaction(address, { poll: !busy });
  const pending = tracking.pending != null;
  const statusView = liquidityStatusView({
    busy,
    status,
    error,
    txHash,
    handoff,
    pending: tracking.pending,
    resolved: tracking.resolved,
    stuck: tracking.stuck,
  });
  // Set once a handed-off or resumed transaction confirms; re-reads the positions.
  const trackedConfirmation = statusView.confirmedHash;

  const approvalMode: ApprovalMode = unlimitedApproval ? "unlimited" : "exact";

  // The fee pills also offer the pool the modal opened on and the one selected
  // when the list leaves them out: "Manage" opens an NFT's own tier even when only
  // another tier is listed (poolForPosition), and a refresh can drop either.
  const pairPools = useMemo(() => {
    if (!tokenA || !tokenB) return [];
    return findPoolsForPair(withPools(pools, initialPool, selectedPool), tokenA.address, tokenB.address);
  }, [pools, initialPool, selectedPool, tokenA, tokenB]);

  // The selection follows the pair, never a refresh of the list (nextSelectedPool).
  useEffect(() => {
    setSelectedPool((prev) =>
      tokenA && tokenB ? nextSelectedPool(prev, pools, tokenA.address, tokenB.address) : null,
    );
  }, [tokenA, tokenB, pools]);

  // A new pair starts with no amounts. Keyed on the pair alone, not the pool
  // list: My Nest's widget re-fetches its pools every minute, and clearing on that
  // refresh wiped typed amounts and the chosen NFT while the modal stayed open (on
  // staging the first NFT was then silently re-chosen). Neither the pool nor the
  // chosen NFT changes on a refresh: the effect above keeps the pool, and the one
  // below re-checks the NFT whenever the pool's positions change.
  useEffect(() => {
    setAmount0("");
    setAmount1("");
    setQuoted(null);
    sentDeposit.current = null;
  }, [tokenA, tokenB]);

  // A deposit sent from this form ended in a way that means it went through, or
  // may have: clear its amounts as a direct success does, so Add is not left one
  // click from a second deposit once a handed-off send confirms.
  const trackedEnding = tracking.resolved;
  useEffect(() => {
    if (!clearsSentAmounts(trackedEnding, sentDeposit.current)) return;
    sentDeposit.current = null;
    setAmount0("");
    setAmount1("");
    setQuoted(null);
  }, [trackedEnding]);

  const depositA = useMemo(() => {
    if (!selectedPool || !tokenA || !tokenB) return tokenA;
    return norm(selectedPool.token0Address) === norm(tokenA.address)
      ? tokenA
      : tokenB;
  }, [selectedPool, tokenA, tokenB]);

  const depositB = useMemo(() => {
    if (!selectedPool || !tokenA || !tokenB) return tokenB;
    return norm(selectedPool.token0Address) === norm(tokenA.address)
      ? tokenB
      : tokenA;
  }, [selectedPool, tokenA, tokenB]);

  const {
    decimals: depositDecimals,
    failed: decimalsFailed,
    retry: retryDecimals,
  } = useLiquidityDecimals(depositA?.address, depositB?.address);

  const pool = selectedPool;
  // A pool from the second indexed v2 factory has no router here, so say so
  // instead of enabling a button whose only outcome is a confusing throw.
  const unroutable = poolRoutingSupport(pool?.factory) === "unsupported";

  useEffect(() => {
    let cancelled = false;
    setFeeFailed(false);
    if (pool?.version === "v3") {
      setFee(null);
      void readPoolFee(pool.poolHash as Address)
        .then((value) => { if (!cancelled) setFee(value); })
        .catch(() => {
          if (cancelled) return;
          setFee(null);
          setFeeFailed(true);
        });
    } else {
      setFee(pool?.fee ?? null);
    }
    return () => { cancelled = true; };
  }, [pool, feeAttempt]);

  const positionsRequest = useRef(0);
  const refreshPositions = useCallback(async () => {
    const request = ++positionsRequest.current;
    setV2Lp(0n);
    if (!address || !pool) return;
    try {
      if (pool.version === "v3") {
        const nextPositions = await fetchV3Positions(address as Address);
        if (request !== positionsRequest.current) return;
        setPositions(nextPositions);
        setPositionsOwner(address.toLowerCase());
      } else {
        const balance = await fetchV2LpBalance(pool.poolHash as Address, address as Address);
        if (request === positionsRequest.current) setV2Lp(balance);
      }
    } catch {
      /* ignore */
    }
  }, [address, pool]);

  useEffect(() => {
    refreshPositions();
  }, [refreshPositions]);

  // A handed-off or resumed transaction confirmed: re-read positions once for it.
  // Keyed on the hash, so neither a pool switch (the effect above re-reads then)
  // nor the next action clearing the line triggers a second read.
  const refreshedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!trackedConfirmation || trackedConfirmation === refreshedFor.current) return;
    refreshedFor.current = trackedConfirmation;
    void refreshPositions();
  }, [trackedConfirmation, refreshPositions]);

  const matchingPositions = useMemo(() => {
    if (!pool || pool.version !== "v3" || positionsOwner !== address?.toLowerCase()) return [];
    return positionsForPool(positions, pool.token0Address, pool.token1Address, fee);
  }, [positions, positionsOwner, address, pool, fee]);

  // Prefers the NFT "Manage" was clicked on over the first one listed: with two
  // NFTs in one tier, "Remove 100%" otherwise exited the other one.
  const wantedPosition = position ?? null;
  useEffect(() => {
    setSelectedPos((previous) => nextSelectedPosition(previous, matchingPositions, wantedPosition));
  }, [matchingPositions, wantedPosition]);

  const addRows = useMemo<DisclosureRow[]>(() => {
    if (!pool || !depositA || !depositB || !depositDecimals) return [];
    return depositDisclosure({
      version: pool.version,
      symbolA: depositA.symbol,
      symbolB: depositB.symbol,
      amountA: amount0,
      amountB: amount1,
      decimalsA: depositDecimals.a,
      decimalsB: depositDecimals.b,
      slippageBps: DEFAULT_SLIPPAGE_BPS,
      approvalMode,
    });
  }, [pool, depositA, depositB, amount0, amount1, approvalMode, depositDecimals]);

  const removeRows = useMemo<DisclosureRow[]>(() => {
    if (!pool) return [];
    return withdrawalDisclosure({
      version: pool.version,
      slippageBps: DEFAULT_SLIPPAGE_BPS,
      approvalMode,
      lpAmount:
        pool.version === "v2" && v2Lp > 0n
          ? formatRaw((v2Lp * BigInt(removePct)) / 100n, 18)
          : undefined,
    });
  }, [pool, approvalMode, v2Lp, removePct]);

  // amount0 is depositA and amount1 is depositB, so each quote is cut to the
  // decimals of the side it fills. A quote made before those decimals were read
  // is cut by the effect below once they are.
  const onAmount0 = (v: string) => {
    setAmount0(v);
    if (pool) {
      setAmount1(quoteOtherAmount(v, pool.reserve0, pool.reserve1, depositDecimals?.b));
      setQuoted("b");
    }
  };
  const onAmount1 = (v: string) => {
    setAmount1(v);
    if (pool) {
      setAmount0(quoteOtherAmount(v, pool.reserve1, pool.reserve0, depositDecimals?.a));
      setQuoted("a");
    }
  };

  useEffect(() => {
    if (!depositDecimals) return;
    if (quoted === "b") setAmount1((v) => truncateDecimalAmount(v, depositDecimals.b));
    if (quoted === "a") setAmount0((v) => truncateDecimalAmount(v, depositDecimals.a));
  }, [depositDecimals, quoted]);

  const selectToken = (t: LpToken) => {
    if (pickSide === "a") {
      if (tokenB && norm(tokenB.address) === norm(t.address)) setTokenB(null);
      setTokenA(t);
    } else if (pickSide === "b") {
      if (tokenA && norm(tokenA.address) === norm(t.address)) setTokenA(null);
      setTokenB(t);
    }
    setPickSide(null);
  };

  const swapTokens = () => {
    setTokenA(tokenB);
    setTokenB(tokenA);
  };

  const beginAction = () => {
    setBusy(true);
    setError(null);
    setStatus("Confirm in your wallet…");
    setTxHash(null);
    setHandoff(false);
    // The last transaction's ending has been seen; it must not speak for this action.
    tracking.acknowledge();
  };
  const onBroadcast = (hash: `0x${string}`) => {
    setTxHash(hash);
    setStatus(LIQUIDITY_STATUS_COPY.pending);
  };
  // The receipt wait ran out, or another send is still pending: tracking reports
  // that hash from here until it ends.
  const handOff = (hash: `0x${string}`) => {
    setTxHash(hash);
    setStatus(null);
    setHandoff(true);
  };

  const handleAdd = async () => {
    if (!walletProvider || !address) {
      setWalletOpen(true);
      return;
    }
    if (!pool || !depositA || !depositB) {
      setError("Select a token pair with an existing pool");
      return;
    }
    beginAction();
    try {
      const hash = await addLiquidity({
        provider: walletProvider,
        owner: address as Address,
        version: pool.version,
        poolAddress: pool.poolHash as Address,
        tokenA: pool.token0Address as Address,
        tokenB: pool.token1Address as Address,
        amountA: amount0,
        amountB: amount1,
        useNativeEth: true,
        onBroadcast: (hash) => {
          sentDeposit.current = hash;
          onBroadcast(hash);
        },
        // Passed explicitly, not left to defaults: these are the two numbers the
        // summary above the button promised, so they have to be the same numbers.
        slippageBps: DEFAULT_SLIPPAGE_BPS,
        approvalMode,
      });
      setTxHash(hash);
      setStatus("Liquidity added");
      setAmount0("");
      setAmount1("");
      setQuoted(null);
      await refreshPositions();
    } catch (e) {
      if (e instanceof LiquidityPendingError) {
        handOff(e.hash);
        return;
      }
      setError(e instanceof Error ? e.message : "Add liquidity failed");
      setStatus(null);
    } finally {
      setBusy(false);
    }
  };

  const handleRemove = async () => {
    if (!walletProvider || !address) {
      setWalletOpen(true);
      return;
    }
    if (!pool) return;
    beginAction();
    try {
      let hash: `0x${string}`;
      if (pool.version === "v3") {
        const pos = matchingPositions.find((p) => p.tokenId === selectedPos);
        if (!pos) throw new Error("Select a position to remove");
        hash = await removeV3Liquidity({
          provider: walletProvider,
          owner: address as Address,
          tokenId: pos.tokenId,
          poolAddress: pool.poolHash as Address,
          liquidity: pos.liquidity,
          percent: removePct,
          slippageBps: DEFAULT_SLIPPAGE_BPS,
          onBroadcast,
        });
      } else {
        if (v2Lp <= 0n) throw new Error("No LP tokens in this pool");
        hash = await removeV2Liquidity({
          provider: walletProvider,
          owner: address as Address,
          pair: pool.poolHash as Address,
          tokenA: pool.token0Address as Address,
          tokenB: pool.token1Address as Address,
          liquidity: v2Lp,
          percent: removePct,
          slippageBps: DEFAULT_SLIPPAGE_BPS,
          approvalMode,
          onBroadcast,
        });
      }
      setTxHash(hash);
      setStatus("Liquidity removed");
      await refreshPositions();
    } catch (e) {
      if (e instanceof LiquidityPendingError) {
        handOff(e.hash);
        return;
      }
      setError(e instanceof Error ? e.message : "Remove liquidity failed");
      setStatus(null);
    } finally {
      setBusy(false);
    }
  };

  const explorer = EXPLORER_BASE;

  const title =
    tokenA && tokenB
      ? `${tokenA.symbol} / ${tokenB.symbol}`
      : "Manage position";

  return (
    <>
      {/* L3 surface: bg-black/60 + the one sanctioned blur; solid popover
          panel with the system's only drop shadow. */}
      <div
        className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-3"
        onClick={onClose}
      >
        <div
          className="relative w-full max-w-[420px] max-h-[92vh] rounded border border-border bg-popover shadow-[0_24px_48px_-24px_rgba(0,0,0,0.6)] overflow-hidden flex flex-col"
          onClick={(e) => e.stopPropagation()}
        >
          {pickSide && (
            <TokenPickerSheet
              tokens={catalog}
              holdings={holdings}
              holdingsLoading={holdingsLoading}
              exclude={pickSide === "a" ? tokenB?.address : tokenA?.address}
              onSelect={selectToken}
              onClose={() => setPickSide(null)}
            />
          )}

          <div className="flex items-center justify-between px-5 pt-5 pb-3">
            <div className="min-w-0">
              <div className="text-[17px] font-semibold tracking-tight truncate">
                {title}
              </div>
              <div className="num text-[12px] text-muted-foreground">
                {pool
                  ? `${pool.version} · ${formatFeePercent(fee)}${
                      pool.version === "v3" ? " · full range" : ""
                    }`
                  : tokenA && tokenB
                    ? "No pool found for this pair"
                    : "Select a token pair"}
              </div>
            </div>
            <button
              type="button"
              onClick={onClose}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors duration-150 hover:bg-muted/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
              aria-label="Close"
            >
              <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                <path d="M18 6 6 18M6 6l12 12" />
              </svg>
            </button>
          </div>

          <div className="px-5 mb-3">
            <div className="text-[13px] font-medium text-muted-foreground mb-2">
              Select pair
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setPickSide("a")}
                className="flex-1 flex items-center justify-center gap-2 rounded border border-border bg-secondary/50 px-3 py-2.5 transition-colors duration-150 hover:bg-secondary min-w-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
              >
                {tokenA ? (
                  <>
                    <TokenAvatar
                      symbol={tokenA.symbol}
                      address={tokenA.address}
                      image={tokenA.image}
                      size={22}
                    />
                    <span className="text-[14px] font-semibold truncate">
                      {tokenA.symbol}
                    </span>
                  </>
                ) : (
                  <span className="text-[14px] font-semibold">Choose token</span>
                )}
                <svg className="h-3.5 w-3.5 text-muted-foreground shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                  <path d="m6 9 6 6 6-6" />
                </svg>
              </button>
              <button
                type="button"
                onClick={swapTokens}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded border border-border bg-card text-muted-foreground transition-colors duration-150 hover:border-primary/40 hover:text-primary active:translate-y-px focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                title="Switch tokens"
              >
                <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <path d="M7 16V4M7 4 3 8M7 4l4 4M17 8v12M17 20l4-4M17 20l-4-4" />
                </svg>
              </button>
              <button
                type="button"
                onClick={() => setPickSide("b")}
                className="flex-1 flex items-center justify-center gap-2 rounded border border-border bg-secondary/50 px-3 py-2.5 transition-colors duration-150 hover:bg-secondary min-w-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
              >
                {tokenB ? (
                  <>
                    <TokenAvatar
                      symbol={tokenB.symbol}
                      address={tokenB.address}
                      image={tokenB.image}
                      size={22}
                    />
                    <span className="text-[14px] font-semibold truncate">
                      {tokenB.symbol}
                    </span>
                  </>
                ) : (
                  <span className="text-[14px] font-semibold">Choose token</span>
                )}
                <svg className="h-3.5 w-3.5 text-muted-foreground shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                  <path d="m6 9 6 6 6-6" />
                </svg>
              </button>
            </div>

            {pairPools.length > 1 && (
              <div className="mt-3 flex flex-wrap gap-1.5">
                {pairPools.map((p) => {
                  const active = pool?.poolHash === p.poolHash;
                  return (
                    <button
                      key={p.poolHash}
                      type="button"
                      aria-pressed={active}
                      onClick={() => {
                        // Only a switch resets: the fee is re-read when the pool
                        // changes, so clearing it for the active pill would leave
                        // it unknown and the Remove tab empty.
                        if (active) return;
                        setSelectedPool(p);
                        setSelectedPos(null);
                        setFee(null);
                      }}
                      className={`inline-flex h-6 items-center rounded border px-2 font-mono text-[11px] transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
                        active
                          ? "border-primary/40 bg-primary/[0.10] text-foreground heat-edge-primary"
                          : "border-border bg-card/60 text-muted-foreground hover:border-foreground/25 hover:text-foreground"
                      }`}
                    >
                      {p.version} {formatFeePercent(p.fee)}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className="px-5 mb-3">
            {/* Control-level segmented control per the component grammar. */}
            <div className="flex rounded border border-border p-0.5">
              {(["add", "remove"] as const).map((t) => (
                <button
                  key={t}
                  type="button"
                  aria-pressed={tab === t}
                  onClick={() => setTab(t)}
                  className={`h-8 flex-1 rounded text-[13px] font-semibold transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
                    tab === t
                      ? "bg-secondary text-foreground"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {t === "add" ? "Add" : "Remove"}
                </button>
              ))}
            </div>
          </div>

          <div className="px-5 pb-5 space-y-3 overflow-y-auto">
            {tab === "add" ? (
              <>
                <AmountBubble
                  label="Deposit"
                  token={depositA}
                  value={amount0}
                  onChange={onAmount0}
                  onPickToken={() => setPickSide("a")}
                />
                <AmountBubble
                  label="Deposit"
                  token={depositB}
                  value={amount1}
                  onChange={onAmount1}
                  onPickToken={() => setPickSide("b")}
                />
                <p className="text-[12px] text-muted-foreground/70 px-1 leading-relaxed">
                  {!pool
                    ? "No Nest-indexed pool for this pair yet — pick another pair."
                    : pool.version === "v3"
                      ? "Amounts quoted from reserves. Mints a full-range V3 NFT."
                      : "Amounts quoted from reserves. Uses the Uniswap V2 router."}
                </p>
                <LiquidityDisclosure
                  rows={addRows}
                  explorer={explorer}
                  unlimited={unlimitedApproval}
                  onUnlimitedChange={setUnlimitedApproval}
                />
                {unroutable && (
                  // Risk register: heat tokens, never raw amber.
                  <p className="rounded border border-heat/25 bg-heat/[0.12] px-3 py-2 text-[11px] text-heat">
                    {UNSUPPORTED_DEX_MESSAGE}
                  </p>
                )}
                {decimalsFailed && (
                  <LiquidityRetryLine message={DECIMALS_FAILED_MESSAGE} onRetry={retryDecimals} />
                )}
                <button
                  type="button"
                  disabled={
                    busy ||
                    pending ||
                    !pool ||
                    unroutable ||
                    (!!isConnected && (!amount0 || !amount1 || !depositDecimals))
                  }
                  onClick={handleAdd}
                  className="h-11 w-full rounded border border-btn/50 bg-transparent text-[14px] font-semibold text-btn-ink transition-colors duration-150 hover:border-primary hover:bg-primary/10 hover:text-primary active:translate-y-px disabled:pointer-events-none disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                >
                  {!isConnected
                    ? "Connect wallet"
                    : !pool
                      ? "Pool not found"
                      : unroutable
                        ? "Unsupported DEX"
                        : busy
                          ? "Pending…"
                          : "Add liquidity"}
                </button>
              </>
            ) : !pool ? (
              <div className="rounded border border-border/60 bg-muted/25 px-5 py-10 text-center text-[13px] text-muted-foreground">
                Select a token pair with an existing pool to manage positions.
              </div>
            ) : (
              <>
                {pool.version === "v3" ? (
                  feeFailed ? (
                    // Without the tier the filter cannot tell this pool's NFTs
                    // from another tier's, so say that instead of "No positions".
                    <div className="rounded border border-border/60 bg-muted/25 px-5 py-10 text-center">
                      <LiquidityRetryLine
                        message="Could not read this pool's fee tier, so your positions can't be listed."
                        onRetry={() => setFeeAttempt((n) => n + 1)}
                      />
                    </div>
                  ) : matchingPositions.length === 0 ? (
                    <div className="rounded border border-border/60 bg-muted/25 px-5 py-10 text-center">
                      <div className="text-[15px] font-semibold mb-1">
                        No positions
                      </div>
                      <p className="text-[13px] text-muted-foreground">
                        No open V3 NFT for this pool in your wallet.
                      </p>
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {matchingPositions.map((p) => {
                        const active = selectedPos === p.tokenId;
                        return (
                          <button
                            key={String(p.tokenId)}
                            type="button"
                            aria-pressed={active}
                            onClick={() => setSelectedPos(p.tokenId)}
                            className={`w-full text-left rounded px-4 py-3.5 border transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
                              active
                                ? "border-primary/40 bg-primary/[0.10] heat-edge-primary"
                                : "border-border bg-muted/25 hover:border-foreground/25 hover:bg-primary/[0.06]"
                            }`}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="num text-[14px] font-semibold">
                                Position #{p.tokenId.toString()}
                              </span>
                              <span className="num text-[12px] text-muted-foreground">
                                {formatFeePercent(p.fee)}
                              </span>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  )
                ) : (
                  <div className="rounded border border-border/60 bg-muted/25 px-4 py-4">
                    <div className="text-[13px] text-muted-foreground mb-1">
                      LP token balance
                    </div>
                    <div className="num text-[22px] font-semibold">
                      {formatRaw(v2Lp, 18)}
                    </div>
                  </div>
                )}

                <div className="rounded border border-border/60 bg-muted/25 px-4 py-4">
                  <div className="flex items-center justify-between mb-3">
                    <span className="text-[13px] text-muted-foreground">
                      Withdraw
                    </span>
                    <span className="num text-[15px] font-semibold">
                      {removePct}%
                    </span>
                  </div>
                  <input
                    type="range"
                    min={1}
                    max={100}
                    value={removePct}
                    onChange={(e) => setRemovePct(Number(e.target.value))}
                    className="w-full accent-primary"
                  />
                  <div className="mt-3 flex gap-2">
                    {[25, 50, 75, 100].map((n) => (
                      <button
                        key={n}
                        type="button"
                        aria-pressed={removePct === n}
                        onClick={() => setRemovePct(n)}
                        className={`num h-7 flex-1 rounded border text-[12px] font-semibold transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
                          removePct === n
                            ? "border-border bg-secondary text-foreground"
                            : "border-border bg-secondary/30 text-muted-foreground hover:text-foreground"
                        }`}
                      >
                        {n}%
                      </button>
                    ))}
                  </div>
                </div>

                <LiquidityDisclosure
                  rows={removeRows}
                  explorer={explorer}
                  unlimited={pool.version === "v2" ? unlimitedApproval : undefined}
                  onUnlimitedChange={
                    pool.version === "v2" ? setUnlimitedApproval : undefined
                  }
                />

                {unroutable && (
                  // Risk register: heat tokens, never raw amber.
                  <p className="rounded border border-heat/25 bg-heat/[0.12] px-3 py-2 text-[11px] text-heat">
                    {UNSUPPORTED_DEX_MESSAGE}
                  </p>
                )}
                <button
                  type="button"
                  disabled={
                    busy ||
                    pending ||
                    unroutable ||
                    (pool.version === "v3"
                      ? matchingPositions.length === 0
                      : v2Lp <= 0n)
                  }
                  onClick={handleRemove}
                  className="h-11 w-full rounded border border-btn/50 bg-transparent text-[14px] font-semibold text-btn-ink transition-colors duration-150 hover:border-primary hover:bg-primary/10 hover:text-primary active:translate-y-px disabled:pointer-events-none disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                >
                  {!isConnected
                    ? "Connect wallet"
                    : unroutable
                      ? "Unsupported DEX"
                      : busy
                        ? "Pending…"
                        : `Remove ${removePct}%`}
                </button>
              </>
            )}

            <LiquidityStatus view={statusView} explorer={explorer} onClear={tracking.clear} />
          </div>
        </div>
      </div>
      <WalletConnectModal open={walletOpen} onClose={() => setWalletOpen(false)} />
    </>
  );
}
