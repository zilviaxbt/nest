"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useWallet } from "@/lib/wallet/context";
import { useSwapConfig } from "@/lib/swap/hooks/useSwapConfig";
import { useSwapQuote } from "@/lib/swap/hooks/useSwapQuote";
import { useSwapExecution } from "@/lib/swap/hooks/useSwapExecution";
import { useWalletBalances } from "@/lib/swap/hooks/useWalletBalances";
import { useLiveSwapBalances } from "@/lib/swap/hooks/useLiveSwapBalances";
import { useNestFeeTier } from "@/lib/swap/hooks/useNestFeeTier";
import { fetchTokenRef, SwapClientError } from "@/lib/swap/client";
import { isValidPositiveAmount, toBaseUnits } from "@/lib/swap/format";
import { NATIVE_TOKEN_ADDRESS, ROBINHOOD_CHAIN_ID } from "@/lib/swap/constants";
import { regionNotice } from "@/lib/swap/region-copy";
import {
  computeMaxAmount,
  computeUsdValues,
  isCrossChain,
  regionRefusalFrom,
  resolvePrimaryButton,
  resolveRegionBlock,
} from "@/lib/swap/widget-logic";
import type { SwapErrorToken, TokenRef } from "@/lib/swap/types";
import { SwapHeader } from "@/components/swap/SwapHeader";
import { SwapAssetPanel } from "@/components/swap/SwapAssetPanel";
import { SwapDirectionButton } from "@/components/swap/SwapDirectionButton";
import { SwapPrimaryButton } from "@/components/swap/SwapPrimaryButton";
import { QuoteSummary } from "@/components/swap/QuoteSummary";
import { FeeTierNotice } from "@/components/swap/FeeTierNotice";
import { CrossChainRouteSummary } from "@/components/swap/CrossChainRouteSummary";
import { SwapWarningPanel } from "@/components/swap/SwapWarningPanel";
import { SwapProgressTracker } from "@/components/swap/SwapProgressTracker";
import { TokenSelectionModal } from "@/components/swap/TokenSelectionModal";
import { ETH_LOGO, knownTokenLogo } from "@/lib/known-token-logos";
import { useTokenImages } from "@/lib/token-image-cache";
import { tokenChoiceKey } from "@/components/swap/TokenList";
import { WalletConnectModal } from "@/components/wallet/WalletConnectModal";

// Native ETH never round-trips to /api/swap/token (see useTokenRef), so this
// literal — not the server resolver — is what the ticket renders. It has to
// carry the logo itself or the panel falls back to a letter tile.
const NATIVE_ETH = (chainId: number): TokenRef => ({
  chainId,
  address: NATIVE_TOKEN_ADDRESS,
  symbol: "ETH",
  name: "Ether",
  decimals: 18,
  isNative: true,
  logoUrl: ETH_LOGO,
});

/**
 * Resolve a TokenRef; native ETH resolves locally, ERC-20 via the server. The
 * server also says whether THIS viewer may swap the token (the Stock Token
 * region block); `restricted` lands in the same render as the token, and a
 * quote cannot fire before both tokens exist, so it is known before any quote.
 */
function useTokenRef(chainId: number, address: string) {
  const [token, setToken] = useState<TokenRef | null>(null);
  const [restricted, setRestricted] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!address) {
      setToken(null);
      setRestricted(false);
      return;
    }
    if (address.toLowerCase() === NATIVE_TOKEN_ADDRESS) {
      setToken(NATIVE_ETH(chainId));
      setRestricted(false);
      setError(null);
      return;
    }
    const controller = new AbortController();
    setToken(null);
    setRestricted(false);
    fetchTokenRef(chainId, address, controller.signal)
      .then((r) => {
        setToken(r.token);
        setRestricted(r.restriction !== null);
        setError(null);
      })
      .catch((e) => {
        if (controller.signal.aborted) return;
        setError(e instanceof SwapClientError ? e.message : "Could not load token");
      });
    return () => controller.abort();
  }, [chainId, address]);

  return { token, restricted, error };
}

/** Same key as the server's tokenKey(): chainId + lower-case address. */
const refusalKey = (chainId: number, address: string) => `${chainId}:${address.toLowerCase()}`;

export interface SwapClientProps {
  /** Optional preselected input token (e.g. Bridge Monitor → ETH on Ethereum). */
  initialTokenIn?: { chainId: number; address: string };
  /** Optional preselected output token (e.g. from a token page Buy button). */
  initialTokenOut?: { chainId: number; address: string };
}

type ModalSide = "in" | "out" | null;

export function SwapClient({ initialTokenIn, initialTokenOut }: SwapClientProps) {
  const { address, isConnected, walletProvider } = useWallet();
  const { config } = useSwapConfig();

  const [inChainId, setInChainId] = useState<number>(
    initialTokenIn?.chainId ?? ROBINHOOD_CHAIN_ID
  );
  const [inAddress, setInAddress] = useState<string>(
    initialTokenIn?.address ?? NATIVE_TOKEN_ADDRESS
  );
  const [outChainId, setOutChainId] = useState<number>(
    initialTokenOut?.chainId ?? ROBINHOOD_CHAIN_ID
  );
  const [outAddress, setOutAddress] = useState<string>(initialTokenOut?.address ?? "");
  const [amount, setAmount] = useState("");
  const [slippageBps, setSlippageBps] = useState<number | undefined>(undefined);
  const [acknowledged, setAcknowledged] = useState<Record<string, boolean>>({});
  const [modalSide, setModalSide] = useState<ModalSide>(null);
  const [walletModalOpen, setWalletModalOpen] = useState(false);
  const [minimized, setMinimized] = useState(false);
  // Tokens the server refused with a 451 (quote or execute), keyed like the
  // server's tokenKey(). Latched by token rather than by pair so a flip cannot
  // race a stale render; held until reload, since nothing polls for a change.
  const [refusedTokens, setRefusedTokens] = useState<Record<string, true>>({});

  const { token: tokenIn, restricted: tokenInFlagged } = useTokenRef(inChainId, inAddress);
  const {
    token: tokenOut,
    restricted: tokenOutFlagged,
    error: tokenOutError,
  } = useTokenRef(outChainId, outAddress);

  // The Stock Token region state: input side first, then output. A side is
  // blocked when the token route flagged it for this viewer or the server
  // refused it. While blocked, no quote is requested at all.
  const region = useMemo(
    () =>
      resolveRegionBlock(
        tokenIn
          ? {
              symbol: tokenIn.symbol,
              restricted: tokenInFlagged || Boolean(refusedTokens[refusalKey(tokenIn.chainId, tokenIn.address)]),
            }
          : null,
        tokenOut
          ? {
              symbol: tokenOut.symbol,
              restricted: tokenOutFlagged || Boolean(refusedTokens[refusalKey(tokenOut.chainId, tokenOut.address)]),
            }
          : null
      ),
    [tokenIn, tokenOut, tokenInFlagged, tokenOutFlagged, refusedTokens]
  );

  /** Latch a server refusal; a 451 that names no token latches both current sides. */
  const latchRefusal = useCallback(
    (token: SwapErrorToken | null) => {
      const keys = token
        ? [refusalKey(token.chainId, token.address)]
        : [tokenIn, tokenOut].flatMap((t) => (t ? [refusalKey(t.chainId, t.address)] : []));
      if (keys.length === 0) return;
      setRefusedTokens((prev) => {
        if (keys.every((k) => prev[k])) return prev;
        const next = { ...prev };
        for (const k of keys) next[k] = true;
        return next;
      });
    },
    [tokenIn, tokenOut]
  );

  // Token ART is not token METADATA: the resolver reads symbol/name/decimals
  // off the ERC-20 contract, which has no image, so a picked token arrived at
  // the ticket as a letter tile even though the picker had just shown its
  // logo. Robinhood art lives in the shared image cache — the same one the
  // picker reads — so the ticket asks it directly. Keyed on the token rather
  // than on the pick, this also covers deep links, flips and restored state.
  const artIds = useMemo(() => {
    const ids: string[] = [];
    for (const t of [tokenIn, tokenOut]) {
      if (!t || t.logoUrl) continue;
      if (t.chainId !== ROBINHOOD_CHAIN_ID) continue;
      if (t.address.toLowerCase() === NATIVE_TOKEN_ADDRESS) continue;
      ids.push(t.address);
    }
    return ids;
  }, [tokenIn, tokenOut]);
  const tokenArt = useTokenImages(artIds);
  const withArt = useCallback(
    (t: TokenRef | null): TokenRef | null => {
      if (!t || t.logoUrl) return t;
      const url = tokenArt[t.address]?.image ?? knownTokenLogo(t.address, t.symbol);
      return url ? { ...t, logoUrl: url } : t;
    },
    [tokenArt]
  );
  // Display-only clones: the panels get the art, while every hook keyed on
  // token identity keeps the original references and does not re-run.
  const tokenInDisplay = useMemo(() => withArt(tokenIn), [withArt, tokenIn]);
  const tokenOutDisplay = useMemo(() => withArt(tokenOut), [withArt, tokenOut]);

  const { feeTier } = useNestFeeTier(address);
  const { getBalance: getPortfolioBalance, getPriceUsd, refresh: refreshPortfolio } =
    useWalletBalances(address, { includeEthereum: true });
  const { getBalance: getLiveBalance, refresh: refreshLiveBalances } = useLiveSwapBalances(
    address,
    tokenIn,
    tokenOut
  );
  // Prefer live RPC balances for the selected pair (authoritative after swaps).
  // Fall back to the portfolio/Blockscout map for tokens we haven't read yet.
  const balanceIn = getLiveBalance(tokenIn) ?? getPortfolioBalance(tokenIn);
  const balanceOut = getLiveBalance(tokenOut) ?? getPortfolioBalance(tokenOut);

  useEffect(() => {
    if (config && slippageBps === undefined) setSlippageBps(config.defaultSlippageBps);
  }, [config, slippageBps]);

  // Keep the input token in sync with deep-link prefills (e.g. Bridge Monitor
  // ETH → Robinhood). Same “don’t clobber a newer requested value” rule as out.
  const requestedInKey = initialTokenIn
    ? `${initialTokenIn.chainId}:${initialTokenIn.address.toLowerCase()}`
    : null;
  const appliedInKey = useRef<string | null>(requestedInKey);
  useEffect(() => {
    if (!initialTokenIn || !requestedInKey) return;
    if (requestedInKey === appliedInKey.current) return;
    appliedInKey.current = requestedInKey;
    setInChainId(initialTokenIn.chainId);
    setInAddress(initialTokenIn.address);
  }, [initialTokenIn, requestedInKey]);

  // Keep the output token in sync with the page's requested token (e.g. a token
  // pair page prefilling its own contract). `initialTokenOut` can resolve after
  // mount (token metadata loads async) or change (Reverse toggle / navigation),
  // so apply it whenever the address changes — but never clobber a manual pick,
  // which we detect by only reacting to a genuinely new requested value.
  const requestedOutKey = initialTokenOut
    ? `${initialTokenOut.chainId}:${initialTokenOut.address.toLowerCase()}`
    : null;
  const appliedOutKey = useRef<string | null>(requestedOutKey);
  useEffect(() => {
    if (!initialTokenOut || !requestedOutKey) return;
    if (requestedOutKey === appliedOutKey.current) return;
    appliedOutKey.current = requestedOutKey;
    setOutChainId(initialTokenOut.chainId);
    setOutAddress(initialTokenOut.address);
  }, [initialTokenOut, requestedOutKey]);

  const amountBase = useMemo(() => {
    if (!tokenIn || !amount) return undefined;
    if (!isValidPositiveAmount(amount, tokenIn.decimals)) return undefined;
    try {
      return toBaseUnits(amount, tokenIn.decimals);
    } catch {
      return undefined;
    }
  }, [amount, tokenIn]);

  const { quote, loading, error, errorCode, errorToken, refresh } = useSwapQuote({
    swapper: address as `0x${string}` | null,
    tokenInChainId: inChainId,
    tokenOutChainId: outChainId,
    tokenIn: tokenIn?.address as `0x${string}` | undefined,
    tokenOut: tokenOut?.address as `0x${string}` | undefined,
    amount: amountBase,
    slippageBps,
    // Blocked tokens are never quoted: no per-keystroke 451s, no refusal-log spam.
    enabled: !region,
  });

  // A quote refused with 451 latches its token; the block then disables the
  // quote hook, which clears the error.
  useEffect(() => {
    const refusal = regionRefusalFrom({ code: errorCode, token: errorToken });
    if (refusal) latchRefusal(refusal.token);
  }, [errorCode, errorToken, latchRefusal]);

  const execution = useSwapExecution(walletProvider, address);
  const executing = execution.state.phase !== "idle";

  // An execute refused with 451 (at start, or on the re-call after an approval
  // mines or a permit is signed) returns the hook to idle with the refused
  // token: never "Swap failed", never a receipt. Latch it, then reset so a later
  // pair change cannot latch again.
  const executionRefusal = execution.state.refusal;
  const resetExecution = execution.reset;
  useEffect(() => {
    if (!executionRefusal) return;
    latchRefusal(executionRefusal.token);
    resetExecution();
  }, [executionRefusal, latchRefusal, resetExecution]);

  // After a swap settles, re-read live on-chain balances for the selected pair.
  // (Portfolio/Blockscout can lag well past confirmation — that's why the
  // earlier refresh-only-via-wallet-balances fix still showed stale MAX.)
  const executionPhase = execution.state.phase;
  useEffect(() => {
    if (executionPhase !== "completed") return;
    refreshLiveBalances();
    refreshPortfolio();
    // A couple of retries cover brief RPC propagation hiccups.
    const t1 = setTimeout(() => refreshLiveBalances(), 1500);
    const t2 = setTimeout(() => {
      refreshLiveBalances();
      refreshPortfolio();
    }, 5000);
    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
    };
  }, [executionPhase, refreshLiveBalances, refreshPortfolio]);

  const handleReset = useCallback(() => {
    setAmount("");
    setAcknowledged({});
    execution.reset();
    refreshLiveBalances();
  }, [execution, refreshLiveBalances]);
  // Auto-refresh an expiring quote while reviewing (paused during execution).
  useEffect(() => {
    if (!quote || executing) return;
    const ms = new Date(quote.expiresAt).getTime() - Date.now();
    const timer = setTimeout(() => refresh(), Math.max(1000, ms));
    return () => clearTimeout(timer);
  }, [quote, executing, refresh]);

  const unacknowledged = (quote?.warnings ?? []).filter(
    (w) => w.requiresAcknowledgement && !acknowledged[w.code]
  );

  const crossChain = isCrossChain(inChainId, outChainId);

  const insufficientBalance = useMemo(() => {
    if (balanceIn === undefined || !amount) return false;
    const entered = Number(amount);
    return Number.isFinite(entered) && entered > balanceIn;
  }, [balanceIn, amount]);

  const { usdIn, usdOut } = useMemo(() => {
    const enteredIn = amount ? Number(amount) : undefined;
    const enteredOut = quote ? Number(quote.formattedAmountOut) : undefined;
    return computeUsdValues({
      amountIn: enteredIn !== undefined && Number.isFinite(enteredIn) ? enteredIn : undefined,
      amountOut: enteredOut !== undefined && Number.isFinite(enteredOut) ? enteredOut : undefined,
      priceInUsd: getPriceUsd(tokenIn),
      priceOutUsd: getPriceUsd(tokenOut),
    });
  }, [amount, quote, getPriceUsd, tokenIn, tokenOut]);

  const flip = useCallback(() => {
    setInChainId(outChainId);
    setInAddress(outAddress || NATIVE_TOKEN_ADDRESS);
    setOutChainId(inChainId);
    setOutAddress(inAddress);
    setAmount("");
  }, [inChainId, inAddress, outChainId, outAddress]);

  const onMax = useCallback(() => {
    if (balanceIn === undefined || !tokenIn) return;
    setAmount(computeMaxAmount(balanceIn, tokenIn.isNative));
  }, [balanceIn, tokenIn]);

  const primary = resolvePrimaryButton({
    isConnected,
    hasTokenOut: Boolean(tokenOut),
    hasValidAmount: Boolean(amountBase),
    quoteReady: Boolean(quote),
    loading,
    hasUnacknowledgedWarnings: unacknowledged.length > 0,
    crossChain,
    insufficientBalance,
    regionBlock: region,
  });

  const onPrimary = useCallback(() => {
    if (primary.intent === "connect") {
      setWalletModalOpen(true);
      return;
    }
    if (primary.intent === "review" && quote) {
      void execution.start(quote.quoteId);
    }
  }, [primary.intent, quote, execution]);

  const handleSelect = (side: Exclude<ModalSide, null>) => (chainId: number, tokenAddress: string) => {
    if (side === "in") {
      setInChainId(chainId);
      setInAddress(tokenAddress);
    } else {
      setOutChainId(chainId);
      setOutAddress(tokenAddress);
    }
  };

  if (config && !config.enabled) {
    return (
      <div className="mx-auto w-full max-w-[480px] rounded-lg border border-border bg-card/75 p-8 text-center font-mono text-[12px] text-muted-foreground">
        Swapping is currently disabled.
      </div>
    );
  }

  return (
    <>
      <div className="mx-auto w-full max-w-[480px] overflow-hidden rounded-lg border border-border bg-card/75">
        <SwapHeader
          slippageBps={slippageBps ?? config?.defaultSlippageBps ?? 50}
          defaultBps={config?.defaultSlippageBps ?? 50}
          maxBps={config?.maxSlippageBps ?? 500}
          onSlippageChange={setSlippageBps}
          minimized={minimized}
          onToggleMinimize={() => setMinimized((m) => !m)}
        />

        {minimized ? null : (
          <div className="p-3 sm:p-4">
            {executing ? (
              <SwapProgressTracker state={execution.state} quote={quote} onReset={handleReset} />
            ) : (
              <>
                <SwapAssetPanel
                  label="You pay"
                  token={tokenInDisplay}
                  chainId={inChainId}
                  amount={amount}
                  onAmountChange={setAmount}
                  usdValue={usdIn}
                  balance={balanceIn}
                  showMax={balanceIn !== undefined && balanceIn > 0}
                  onMax={onMax}
                  onSelectToken={() => setModalSide("in")}
                />

                <SwapDirectionButton onClick={flip} />

                <SwapAssetPanel
                  label="You receive"
                  token={tokenOutDisplay}
                  chainId={outChainId}
                  amount={quote ? quote.formattedAmountOut : ""}
                  readOnly
                  loading={loading && Boolean(amountBase)}
                  usdValue={usdOut}
                  balance={balanceOut}
                  onSelectToken={() => setModalSide("out")}
                />

                {tokenOutError ? (
                  <p className="mt-2 font-mono text-[11px] text-destructive">{tokenOutError}</p>
                ) : null}
                {/* A region refusal speaks once, in the notice under the button. */}
                {error && errorCode !== "REGION_RESTRICTED" ? (
                  <p className="mt-2 font-mono text-[11px] text-destructive">{error}</p>
                ) : null}

                {(quote && crossChain) || (crossChain && amountBase) ? (
                  <div className="mt-2">
                    <CrossChainRouteSummary
                      sourceChainId={inChainId}
                      destinationChainId={outChainId}
                      estimatedDurationSeconds={quote?.estimatedDurationSeconds}
                    />
                  </div>
                ) : null}

                {isConnected && feeTier?.discountEnabled ? (
                  <div className="mt-2">
                    <FeeTierNotice feeTier={feeTier} />
                  </div>
                ) : null}

                {quote ? (
                  <div className="mt-2.5 space-y-2">
                    <QuoteSummary quote={quote} />
                    <SwapWarningPanel
                      warnings={quote.warnings}
                      acknowledged={acknowledged}
                      onAcknowledge={(code, value) =>
                        setAcknowledged((a) => ({ ...a, [code]: value }))
                      }
                    />
                  </div>
                ) : null}

                <div className="mt-3">
                  <SwapPrimaryButton
                    label={primary.label}
                    disabled={primary.disabled}
                    loading={loading && Boolean(amountBase) && primary.intent !== "connect"}
                    onClick={onPrimary}
                  />
                  {/* Copy, muted colour and placement are PROPOSED (docs/AURORA.md, 2026-10-07). */}
                  {region ? (
                    <p role="status" className="mt-2 font-mono text-[11px] text-muted-foreground">
                      {regionNotice(region.symbol)}
                    </p>
                  ) : null}
                </div>
              </>
            )}

          </div>
        )}
      </div>

      <TokenSelectionModal
        open={modalSide !== null}
        onClose={() => setModalSide(null)}
        initialChainId={modalSide === "out" ? outChainId : inChainId}
        selectedKey={
          modalSide === "out"
            ? outAddress
              ? tokenChoiceKey({ chainId: outChainId, address: outAddress, symbol: "", name: "" })
              : undefined
            : tokenChoiceKey({ chainId: inChainId, address: inAddress, symbol: "", name: "" })
        }
        address={address}
        onSelect={modalSide ? handleSelect(modalSide) : () => {}}
      />

      <WalletConnectModal open={walletModalOpen} onClose={() => setWalletModalOpen(false)} />
    </>
  );
}
