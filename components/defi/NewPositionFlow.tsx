"use client";

import { useEffect, useMemo, useState } from "react";
import type { Address } from "viem";
import { useWallet } from "@/lib/wallet/context";
import { WalletConnectModal } from "@/components/wallet/WalletConnectModal";
import type { DefiPoolDto } from "@/blockchain/interfaces/indexer-port";
import {
  addLiquidity,
  depositDisclosure,
  quoteOtherAmount,
  readPoolFee,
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
import { LiquidityDisclosure } from "./LiquidityModal";
import { PoolLiquidityChart } from "./PoolLiquidityChart";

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
  // Display only; see LiquidityModal.
  const [fee, setFee] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [txHash, setTxHash] = useState<string | null>(null);
  const [walletOpen, setWalletOpen] = useState(false);
  const [unlimitedApproval, setUnlimitedApproval] = useState(false);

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
  }, [tokenA, tokenB, pools]);

  const pool = selectedPool;

  useEffect(() => {
    if (pool?.version === "v3") {
      readPoolFee(pool.poolHash as Address)
        .then(setFee)
        .catch(() => setFee(pool.fee));
    } else if (pool) {
      setFee(pool.fee);
    }
  }, [pool]);

  const depositA = useMemo(() => {
    if (!pool || !tokenA || !tokenB) return tokenA;
    return norm(pool.token0Address) === norm(tokenA.address) ? tokenA : tokenB;
  }, [pool, tokenA, tokenB]);

  const depositB = useMemo(() => {
    if (!pool || !tokenA || !tokenB) return tokenB;
    return norm(pool.token0Address) === norm(tokenA.address) ? tokenB : tokenA;
  }, [pool, tokenA, tokenB]);

  const canContinue = Boolean(tokenA && tokenB && pool);

  const disclosureRows = useMemo(() => {
    if (!pool || !depositA || !depositB) return [];
    return depositDisclosure({
      version: pool.version,
      symbolA: depositA.symbol,
      symbolB: depositB.symbol,
      amountA: amount0,
      amountB: amount1,
      slippageBps: DEFAULT_SLIPPAGE_BPS,
      approvalMode,
    });
  }, [pool, depositA, depositB, amount0, amount1, approvalMode]);

  const reset = () => {
    setStep(1);
    setTokenA(ETH_TOKEN);
    setTokenB(null);
    setSelectedPool(null);
    setAmount0("");
    setAmount1("");
    setFee(null);
    setStatus(null);
    setError(null);
    setTxHash(null);
    setPickSide(null);
    setUnlimitedApproval(false);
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

  const onAmount0 = (v: string) => {
    setAmount0(v);
    if (pool) setAmount1(quoteOtherAmount(v, pool.reserve0, pool.reserve1));
  };
  const onAmount1 = (v: string) => {
    setAmount1(v);
    if (pool) setAmount0(quoteOtherAmount(v, pool.reserve1, pool.reserve0));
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
    setBusy(true);
    setError(null);
    setStatus("Confirm in your wallet…");
    setTxHash(null);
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
        // Passed explicitly, not left to defaults: these are the two numbers the
        // summary above the button promised, so they have to be the same numbers.
        slippageBps: DEFAULT_SLIPPAGE_BPS,
        approvalMode,
      });
      setTxHash(hash);
      setStatus("Liquidity added");
      setAmount0("");
      setAmount1("");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Add liquidity failed");
      setStatus(null);
    } finally {
      setBusy(false);
    }
  };

  const explorer = (
    process.env.NEXT_PUBLIC_EXPLORER_URL ||
    "https://robinhoodchain.blockscout.com"
  ).replace(/\/$/, "");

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
      className={`flex-1 flex items-center justify-center gap-2.5 rounded-[20px] px-4 py-4 min-w-0 transition-colors border ${
        token
          ? "bg-muted/40 hover:bg-muted/55 border-border/40"
          : emphasizeEmpty
            ? "bg-foreground text-background hover:opacity-90 border-transparent"
            : "bg-muted/40 hover:bg-muted/55 border-border/40"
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
        {/* Breadcrumb */}
        <nav className="flex items-center gap-2 text-[13px] text-muted-foreground mb-4">
          <button
            type="button"
            onClick={onClose}
            className="hover:text-foreground transition-colors"
          >
            Your positions
          </button>
          <span className="opacity-50">›</span>
          <span className="text-foreground font-medium">New position</span>
        </nav>

        {/* Title row */}
        <div className="flex items-center justify-between gap-3 mb-6 flex-wrap">
          <h1 className="text-[28px] font-semibold tracking-tight">
            New position
          </h1>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={reset}
              className="flex items-center gap-1.5 rounded-full bg-muted/40 hover:bg-muted/60 px-3.5 py-2 text-[13px] font-semibold text-muted-foreground hover:text-foreground transition-colors"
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
              <span className="rounded-full bg-muted/50 border border-border/40 px-3 py-2 text-[13px] font-semibold">
                {pool.version} position
              </span>
            ) : (
              <span className="rounded-full bg-muted/40 border border-border/30 px-3 py-2 text-[13px] font-semibold text-muted-foreground">
                Select pool
              </span>
            )}
          </div>
        </div>

        {/* Mobile step strip */}
        <div className="lg:hidden mb-4 flex items-center gap-2 rounded-[20px] border border-border/40 bg-muted/25 px-4 py-3">
          <span
            className={`flex h-7 w-7 items-center justify-center rounded-full text-[12px] font-bold ${
              step === 1
                ? "bg-foreground text-background"
                : "bg-muted text-muted-foreground"
            }`}
          >
            1
          </span>
          <span className="text-[13px] font-medium flex-1 truncate">
            {step === 1 ? "Select pair and fees" : "Deposit amounts"}
          </span>
          <span className="text-[12px] text-muted-foreground tabular-nums">
            {step} / 2
          </span>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-[260px_1fr] gap-5 items-start">
          {/* Left stepper */}
          <aside className="hidden lg:block rounded-[28px] border border-border/40 bg-muted/25 p-5">
            <ol className="relative space-y-0">
              <li className="relative pb-8 pl-10">
                <div
                  className={`absolute left-[13px] top-8 bottom-0 w-px ${
                    step >= 2 ? "bg-foreground/30" : "bg-border/60"
                  }`}
                />
                <span
                  className={`absolute left-0 top-0 flex h-7 w-7 items-center justify-center rounded-full text-[12px] font-bold ${
                    step === 1
                      ? "bg-foreground text-background"
                      : step > 1
                        ? "bg-foreground/15 text-foreground ring-1 ring-foreground/20"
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
                      ? "bg-foreground text-background"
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

          {/* Main panel */}
          <div className="rounded-[28px] border border-border/40 bg-card shadow-sm overflow-hidden">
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
                    className="h-auto w-10 rounded-full bg-muted/40 hover:bg-muted flex items-center justify-center text-muted-foreground shrink-0 self-center"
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
                    <div className="rounded-2xl border border-border/40 bg-muted/25 px-4 py-4 flex items-center justify-between gap-3">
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
                    <div className="rounded-2xl border border-border/40 bg-muted/25 px-4 py-5 text-center">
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
                            onClick={() => setSelectedPool(p)}
                            className={`w-full rounded-2xl border px-4 py-3.5 text-left transition-colors ${
                              active
                                ? "border-foreground/25 bg-muted/50"
                                : "border-border/40 bg-muted/25 hover:bg-muted/40"
                            }`}
                          >
                            <div className="flex items-center justify-between gap-3">
                              <div>
                                <div className="text-[14px] font-semibold">
                                  {formatFeePercent(p.fee)} · {p.version}
                                </div>
                                <div className="text-[12px] text-muted-foreground">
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
                                <span className="h-5 w-5 rounded-full bg-foreground flex items-center justify-center shrink-0">
                                  <svg
                                    className="h-3 w-3 text-background"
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
                  className="w-full rounded-full bg-foreground text-background text-[16px] font-semibold py-3.5 disabled:opacity-35 hover:opacity-90 transition-opacity"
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
                    className="rounded-full bg-muted/50 hover:bg-muted px-3 py-1.5 text-[12px] font-semibold text-muted-foreground hover:text-foreground transition-colors shrink-0"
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

                <button
                  type="button"
                  disabled={
                    busy ||
                    !pool ||
                    (!!isConnected && (!amount0 || !amount1))
                  }
                  onClick={handleAdd}
                  className="w-full rounded-full bg-primary text-primary-foreground text-[16px] font-semibold py-3.5 disabled:opacity-35 hover:brightness-110 transition-all"
                >
                  {!isConnected
                    ? "Connect wallet"
                    : !pool
                      ? "Pool not found"
                      : busy
                        ? "Pending…"
                        : "Add liquidity"}
                </button>

                {status && (
                  <p className="text-[13px] text-center text-green-400/90">
                    {status}
                  </p>
                )}
                {error && (
                  <p className="text-[13px] text-center text-red-400/90 break-words">
                    {error}
                  </p>
                )}
                {txHash && (
                  <a
                    href={`${explorer}/tx/${txHash}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="block text-center text-[13px] text-primary hover:underline"
                  >
                    View transaction ↗
                  </a>
                )}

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
