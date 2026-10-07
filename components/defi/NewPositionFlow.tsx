"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { Address } from "viem";
import { useLiquidityDecimals, useLiquidityTransaction } from "@/lib/liquidity/hooks";
import { LiquidityPendingError } from "@/lib/liquidity/pending";
import { clearsSentAmounts, LIQUIDITY_STATUS_COPY, liquidityStatusView } from "@/lib/liquidity/status";
import { useWallet } from "@/lib/wallet/context";
import { WalletConnectModal } from "@/components/wallet/WalletConnectModal";
import type { DefiPoolDto } from "@/blockchain/interfaces/indexer-port";
import {
  addLiquidity,
  depositDisclosure,
  quoteOtherAmount,
  readPoolFee,
  truncateDecimalAmount,
  DEFAULT_SLIPPAGE_BPS,
  type ApprovalMode,
} from "@/lib/liquidity/actions";
import { formatFeePercent } from "@/lib/liquidity/constants";
import type { WalletHolding } from "@/lib/swap/hooks/useWalletBalances";
import {
  AmountBubble,
  ETH_TOKEN,
  TokenAvatar,
  TokenPickerSheet,
  findPoolsForPair,
  norm,
  tokensFromPools,
  type LpToken,
  type PickSide,
} from "./lp-shared";
import {
  DECIMALS_FAILED_MESSAGE,
  LiquidityDisclosure,
  LiquidityRetryLine,
  LiquidityStatus,
} from "./LiquidityModal";
import { PoolLiquidityChart } from "./PoolLiquidityChart";
import { EXPLORER_BASE } from "@/lib/explorer/links";

type Step = 1 | 2;

export function NewPositionFlow({
  pools,
  holdings,
  holdingsLoading,
  onClose,
}: {
  pools: DefiPoolDto[];
  holdings: WalletHolding[];
  holdingsLoading: boolean;
  onClose: () => void;
}) {
  const { address, isConnected, walletProvider } = useWallet();
  const catalog = useMemo(() => tokensFromPools(pools), [pools]);

  const [step, setStep] = useState<Step>(1);
  const [tokenA, setTokenA] = useState<LpToken | null>(ETH_TOKEN);
  const [tokenB, setTokenB] = useState<LpToken | null>(null);
  const [selectedPool, setSelectedPool] = useState<DefiPoolDto | null>(null);
  const [pickSide, setPickSide] = useState<PickSide>(null);
  const [amount0, setAmount0] = useState("");
  const [amount1, setAmount1] = useState("");
  // Which amount holds an autoquote; see LiquidityModal.
  const [quoted, setQuoted] = useState<"a" | "b" | null>(null);
  // Display only; see LiquidityModal.
  const [fee, setFee] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [txHash, setTxHash] = useState<string | null>(null);
  // See LiquidityModal: the receipt wait ran out and tracking took over the hash.
  const [handoff, setHandoff] = useState(false);
  const [walletOpen, setWalletOpen] = useState(false);
  const [unlimitedApproval, setUnlimitedApproval] = useState(false);
  // The deposit the typed amounts were last broadcast in; see LiquidityModal.
  const sentDeposit = useRef<string | null>(null);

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

  const approvalMode: ApprovalMode = unlimitedApproval ? "unlimited" : "exact";

  const pairPools = useMemo(() => {
    if (!tokenA || !tokenB) return [];
    return findPoolsForPair(pools, tokenA.address, tokenB.address);
  }, [pools, tokenA, tokenB]);

  useEffect(() => {
    if (!tokenA || !tokenB) {
      setSelectedPool(null);
      return;
    }
    const matches = findPoolsForPair(pools, tokenA.address, tokenB.address);
    if (matches.length === 0) {
      setSelectedPool(null);
      return;
    }
    setSelectedPool((prev) => {
      if (prev && matches.some((m) => m.poolHash === prev.poolHash)) return prev;
      return matches[0];
    });
    setAmount0("");
    setAmount1("");
    setQuoted(null);
    sentDeposit.current = null;
  }, [tokenA, tokenB, pools]);

  // A deposit sent from this form ended in a way that means it went through, or
  // may have; see LiquidityModal.
  const trackedEnding = tracking.resolved;
  useEffect(() => {
    if (!clearsSentAmounts(trackedEnding, sentDeposit.current)) return;
    sentDeposit.current = null;
    setAmount0("");
    setAmount1("");
    setQuoted(null);
  }, [trackedEnding]);

  const pool = selectedPool;

  useEffect(() => {
    let cancelled = false;
    if (pool?.version === "v3") {
      setFee(null);
      void readPoolFee(pool.poolHash as Address)
        .then((value) => { if (!cancelled) setFee(value); })
        .catch(() => { if (!cancelled) setFee(null); });
    } else {
      setFee(pool?.fee ?? null);
    }
    return () => { cancelled = true; };
  }, [pool]);

  const depositA = useMemo(() => {
    if (!pool || !tokenA || !tokenB) return tokenA;
    return norm(pool.token0Address) === norm(tokenA.address) ? tokenA : tokenB;
  }, [pool, tokenA, tokenB]);

  const depositB = useMemo(() => {
    if (!pool || !tokenA || !tokenB) return tokenB;
    return norm(pool.token0Address) === norm(tokenA.address) ? tokenB : tokenA;
  }, [pool, tokenA, tokenB]);

  const {
    decimals: depositDecimals,
    failed: decimalsFailed,
    retry: retryDecimals,
  } = useLiquidityDecimals(depositA?.address, depositB?.address);

  const canContinue = Boolean(tokenA && tokenB && pool);

  const disclosureRows = useMemo(() => {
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

  const reset = () => {
    setStep(1);
    setTokenA(ETH_TOKEN);
    setTokenB(null);
    setSelectedPool(null);
    setAmount0("");
    setAmount1("");
    setQuoted(null);
    setFee(null);
    setStatus(null);
    setError(null);
    setTxHash(null);
    setHandoff(false);
    setPickSide(null);
    setUnlimitedApproval(false);
    sentDeposit.current = null;
    // Starting over: the last transaction's ending must not greet the next pair.
    tracking.acknowledge();
  };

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

  // Each quote is cut to the decimals of the side it fills; see LiquidityModal.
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

  const handleAdd = async () => {
    if (!walletProvider || !address) {
      setWalletOpen(true);
      return;
    }
    if (!pool || !depositA || !depositB) {
      setError("Select a token pair with an existing pool");
      return;
    }
    setBusy(true);
    setError(null);
    setStatus("Confirm in your wallet…");
    setTxHash(null);
    setHandoff(false);
    // See LiquidityModal.beginAction.
    tracking.acknowledge();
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
          setTxHash(hash);
          setStatus(LIQUIDITY_STATUS_COPY.pending);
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
    } catch (e) {
      if (e instanceof LiquidityPendingError) {
        // Tracking reports this hash from here until it ends.
        setTxHash(e.hash);
        setStatus(null);
        setHandoff(true);
        return;
      }
      setError(e instanceof Error ? e.message : "Add liquidity failed");
      setStatus(null);
    } finally {
      setBusy(false);
    }
  };

  const explorer = EXPLORER_BASE;

  const TokenPickButton = ({
    token,
    side,
    emphasizeEmpty,
  }: {
    token: LpToken | null;
    side: "a" | "b";
    emphasizeEmpty?: boolean;
  }) => (
    <button
      type="button"
      onClick={() => setPickSide(side)}
      className={`flex-1 flex items-center justify-center gap-2.5 rounded px-4 py-4 min-w-0 border transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
        token
          ? "border-border bg-secondary/50 hover:bg-secondary"
          : emphasizeEmpty
            ? "border-primary/50 bg-primary/10 text-primary"
            : "border-border bg-secondary/50 hover:bg-secondary"
      }`}
    >
      {token ? (
        <>
          <TokenAvatar
            symbol={token.symbol}
            address={token.address}
            image={token.image}
            size={28}
          />
          <span className="text-[16px] font-semibold truncate">
            {token.symbol}
          </span>
        </>
      ) : (
        <span className="text-[15px] font-semibold">Choose token</span>
      )}
      <svg
        className={`h-3.5 w-3.5 shrink-0 ${
          token ? "text-muted-foreground" : emphasizeEmpty ? "opacity-70" : "text-muted-foreground"
        }`}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.5"
      >
        <path d="m6 9 6 6 6-6" />
      </svg>
    </button>
  );

  return (
    <>
      <div className="max-w-5xl mx-auto">
        {/* Breadcrumb — mono micro-label voice (page-header grammar) */}
        <nav className="terminal-title mb-4 flex items-center gap-2" aria-label="Breadcrumb">
          <button
            type="button"
            onClick={onClose}
            className="terminal-title transition-colors duration-150 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            Intel / Liquidity Pools
          </button>
          <span className="opacity-50">/</span>
          <span className="text-foreground">New position</span>
        </nav>

        {/* Title row */}
        <div className="flex items-center justify-between gap-3 mb-6 flex-wrap">
          <h1 className="text-xl font-semibold leading-tight">
            New position
          </h1>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={reset}
              className="flex h-8 items-center gap-1.5 rounded border border-border bg-secondary/50 px-3 text-[12px] font-semibold text-foreground transition-colors duration-150 hover:bg-secondary active:translate-y-px focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
            >
              <svg
                className="h-3.5 w-3.5"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
              >
                <path d="M3 12a9 9 0 1 0 3-6.7M3 4v5h5" />
              </svg>
              Reset
            </button>
            {pool ? (
              <span className="inline-flex h-6 items-center rounded border border-border bg-card/60 px-2 font-mono text-[11px]">
                {pool.version} position
              </span>
            ) : (
              <span className="inline-flex h-6 items-center rounded border border-border bg-card/60 px-2 font-mono text-[11px] text-muted-foreground">
                Select pool
              </span>
            )}
          </div>
        </div>

        {/* Mobile step strip — round step markers are progress instruments */}
        <div className="lg:hidden mb-4 flex items-center gap-2 rounded border border-border bg-card px-4 py-3">
          <span
            className={`flex h-7 w-7 items-center justify-center rounded-full text-[12px] font-bold ${
              step === 1
                ? "bg-primary text-primary-foreground"
                : "bg-muted text-muted-foreground"
            }`}
          >
            1
          </span>
          <span className="text-[13px] font-medium flex-1 truncate">
            {step === 1 ? "Select pair and fees" : "Deposit amounts"}
          </span>
          <span className="num text-[12px] text-muted-foreground">
            {step} / 2
          </span>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-[260px_1fr] gap-5 items-start">
          {/* Left stepper — round step markers are progress instruments */}
          <aside className="hidden lg:block rounded border border-border bg-card p-5">
            <ol className="relative space-y-0">
              <li className="relative pb-8 pl-10">
                <div
                  className={`absolute left-[13px] top-8 bottom-0 w-px ${
                    step >= 2 ? "bg-primary/40" : "bg-border/60"
                  }`}
                />
                <span
                  className={`absolute left-0 top-0 flex h-7 w-7 items-center justify-center rounded-full text-[12px] font-bold ${
                    step === 1
                      ? "bg-primary text-primary-foreground"
                      : step > 1
                        ? "bg-primary/15 text-foreground ring-1 ring-primary/25"
                        : "bg-muted text-muted-foreground"
                  }`}
                >
                  1
                </span>
                <button
                  type="button"
                  onClick={() => setStep(1)}
                  className="text-left"
                >
                  <div
                    className={`text-[14px] font-semibold leading-snug ${
                      step === 1 ? "text-foreground" : "text-muted-foreground"
                    }`}
                  >
                    Select token pair and fees
                  </div>
                </button>
              </li>
              <li className="relative pl-10">
                <span
                  className={`absolute left-0 top-0 flex h-7 w-7 items-center justify-center rounded-full text-[12px] font-bold ${
                    step === 2
                      ? "bg-primary text-primary-foreground"
                      : "bg-muted text-muted-foreground"
                  }`}
                >
                  2
                </span>
                <div
                  className={`text-[14px] font-semibold leading-snug ${
                    step === 2 ? "text-foreground" : "text-muted-foreground"
                  }`}
                >
                  Set deposit amounts
                </div>
                <p className="mt-1 text-[12px] text-muted-foreground/80 leading-relaxed">
                  Full-range liquidity on Nest (custom ranges coming later).
                </p>
              </li>
            </ol>
          </aside>

          {/* Main panel — L1 card, hairline border, no shadow (elevation spec) */}
          <div className="rounded border border-border bg-card overflow-hidden">
            {step === 1 ? (
              <div className="p-5 sm:p-6 space-y-6">
                <div>
                  <h2 className="text-[18px] font-semibold tracking-tight mb-1">
                    Select pair
                  </h2>
                  <p className="text-[13px] text-muted-foreground">
                    Choose the tokens you want to provide liquidity for. Only
                    Nest-indexed Uniswap pools are available.
                  </p>
                </div>

                <div className="flex items-stretch gap-2">
                  <TokenPickButton token={tokenA} side="a" />
                  <button
                    type="button"
                    onClick={swapTokens}
                    className="flex h-8 w-8 shrink-0 items-center justify-center self-center rounded border border-border bg-card text-muted-foreground transition-colors duration-150 hover:border-primary/40 hover:text-primary active:translate-y-px focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                    title="Switch tokens"
                  >
                    <svg
                      className="h-4 w-4"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                    >
                      <path d="M7 16V4M7 4 3 8M7 4l4 4M17 8v12M17 20l4-4M17 20l-4-4" />
                    </svg>
                  </button>
                  <TokenPickButton
                    token={tokenB}
                    side="b"
                    emphasizeEmpty={!tokenB}
                  />
                </div>

                <div>
                  <h3 className="text-[15px] font-semibold mb-1">Fee tier</h3>
                  <p className="text-[13px] text-muted-foreground mb-3">
                    The amount earned providing liquidity. Choose a Nest pool
                    that matches your pair.
                  </p>

                  {!tokenA || !tokenB ? (
                    <div className="rounded border border-border bg-muted/25 px-4 py-4 flex items-center justify-between gap-3">
                      <div>
                        <div className="text-[14px] font-semibold text-muted-foreground">
                          — fee tier
                        </div>
                        <div className="text-[12px] text-muted-foreground/70">
                          The % you will earn in fees
                        </div>
                      </div>
                    </div>
                  ) : pairPools.length === 0 ? (
                    <div className="rounded border border-border bg-muted/25 px-4 py-5 text-center">
                      <div className="text-[14px] font-semibold mb-1">
                        No Nest pool for this pair
                      </div>
                      <p className="text-[12px] text-muted-foreground">
                        Pick another token combination from indexed V2/V3 pools.
                      </p>
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {pairPools.map((p) => {
                        const active = pool?.poolHash === p.poolHash;
                        return (
                          <button
                            key={p.poolHash}
                            type="button"
                            aria-pressed={active}
                            onClick={() => setSelectedPool(p)}
                            className={`w-full rounded border px-4 py-3.5 text-left transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
                              active
                                ? "border-primary/40 bg-primary/[0.10] heat-edge-primary"
                                : "border-border bg-muted/25 hover:border-foreground/25 hover:bg-primary/[0.06]"
                            }`}
                          >
                            <div className="flex items-center justify-between gap-3">
                              <div>
                                <div className="num text-[14px] font-semibold">
                                  {formatFeePercent(p.fee)} · {p.version}
                                </div>
                                <div className="num text-[12px] text-muted-foreground">
                                  TVL{" "}
                                  {p.tvl >= 1e6
                                    ? `$${(p.tvl / 1e6).toFixed(2)}M`
                                    : p.tvl >= 1e3
                                      ? `$${(p.tvl / 1e3).toFixed(1)}K`
                                      : p.tvl > 0
                                        ? `$${p.tvl.toFixed(0)}`
                                        : "—"}
                                  {p.version === "v3" ? " · full range" : ""}
                                </div>
                              </div>
                              {active ? (
                                <span className="h-5 w-5 rounded-full bg-primary flex items-center justify-center shrink-0">
                                  <svg
                                    className="h-3 w-3 text-primary-foreground"
                                    viewBox="0 0 24 24"
                                    fill="none"
                                    stroke="currentColor"
                                    strokeWidth="3"
                                  >
                                    <path d="m5 12 5 5L20 7" />
                                  </svg>
                                </span>
                              ) : (
                                <span className="h-5 w-5 rounded-full border border-border/60 shrink-0" />
                              )}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>

                <button
                  type="button"
                  disabled={!canContinue}
                  onClick={() => setStep(2)}
                  className="h-11 w-full rounded border border-btn/50 bg-transparent text-[14px] font-semibold text-btn-ink transition-colors duration-150 hover:border-primary hover:bg-primary/10 hover:text-primary active:translate-y-px disabled:pointer-events-none disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                >
                  Continue
                </button>
              </div>
            ) : (
              <div className="p-5 sm:p-6 space-y-5">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <h2 className="text-[18px] font-semibold tracking-tight mb-1">
                      Deposit amounts
                    </h2>
                    <p className="text-[13px] text-muted-foreground">
                      {tokenA && tokenB
                        ? `${tokenA.symbol} / ${tokenB.symbol}`
                        : "Specify how much to add"}
                      {pool
                        ? ` · ${pool.version} · ${formatFeePercent(fee)}`
                        : ""}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setStep(1)}
                    className="inline-flex h-8 shrink-0 items-center rounded border border-border bg-secondary/50 px-3 text-[12px] font-semibold text-foreground transition-colors duration-150 hover:bg-secondary active:translate-y-px focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                  >
                    Edit pair
                  </button>
                </div>

                <AmountBubble
                  label="Deposit"
                  token={depositA}
                  value={amount0}
                  onChange={onAmount0}
                  onPickToken={() => {
                    setStep(1);
                    setPickSide("a");
                  }}
                />
                <AmountBubble
                  label="Deposit"
                  token={depositB}
                  value={amount1}
                  onChange={onAmount1}
                  onPickToken={() => {
                    setStep(1);
                    setPickSide("b");
                  }}
                />

                <p className="text-[12px] text-muted-foreground/70 px-1 leading-relaxed">
                  {!pool
                    ? "No Nest-indexed pool for this pair."
                    : pool.version === "v3"
                      ? "Amounts quoted from reserves. Mints a full-range V3 NFT."
                      : "Amounts quoted from reserves. Uses the Uniswap V2 router."}
                </p>

                <LiquidityDisclosure
                  rows={disclosureRows}
                  explorer={explorer}
                  unlimited={unlimitedApproval}
                  onUnlimitedChange={setUnlimitedApproval}
                />

                {decimalsFailed && (
                  <LiquidityRetryLine message={DECIMALS_FAILED_MESSAGE} onRetry={retryDecimals} />
                )}

                <button
                  type="button"
                  disabled={
                    busy ||
                    pending ||
                    !pool ||
                    (!!isConnected && (!amount0 || !amount1 || !depositDecimals))
                  }
                  onClick={handleAdd}
                  className="h-11 w-full rounded border border-btn/50 bg-transparent text-[14px] font-semibold text-btn-ink transition-colors duration-150 hover:border-primary hover:bg-primary/10 hover:text-primary active:translate-y-px disabled:pointer-events-none disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                >
                  {!isConnected
                    ? "Connect wallet"
                    : !pool
                      ? "Pool not found"
                      : busy
                        ? "Pending…"
                        : "Add liquidity"}
                </button>

                <LiquidityStatus view={statusView} explorer={explorer} onClear={tracking.clear} />

                {pool ? (
                  <div className="pt-1">
                    <PoolLiquidityChart
                      pool={pool}
                      amount0={amount0}
                      amount1={amount1}
                    />
                  </div>
                ) : null}
              </div>
            )}
          </div>
        </div>
      </div>

      {pickSide && (
        <TokenPickerSheet
          tokens={catalog}
          holdings={holdings}
          holdingsLoading={holdingsLoading}
          exclude={pickSide === "a" ? tokenB?.address : tokenA?.address}
          onSelect={selectToken}
          onClose={() => setPickSide(null)}
          presentation="overlay"
        />
      )}

      <WalletConnectModal open={walletOpen} onClose={() => setWalletOpen(false)} />
    </>
  );
}
