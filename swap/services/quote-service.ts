import type {
  NestQuoteRequest,
  NestSwapQuote,
  SwapWarning,
} from "@/lib/swap/types";
import { formatTokenAmount } from "@/lib/swap/format";
import { getSwapConfig } from "../config/swap-config";
import { isSupportedChainId } from "../domain/chains";
import { SwapError } from "../domain/errors";
import { resolveFeePolicy, bpsToPercentString } from "../domain/fee-policy";
import { normalizeTokenAddress } from "../domain/native-token";
import { assertRegionAllows, type SwapRequestContext } from "../domain/region-policy";
import { routeKindFrom, type ExecutionKind } from "../domain/route-kind";
import { classifyStockToken, noteUnlistedStockToken } from "../domain/stock-tokens";
import { sameToken } from "../domain/token-ref";
import type { StoredRouteKind, StoredSwapQuote } from "../domain/types";
import type { SwapProvider } from "../provider/swap-provider";
import { swapLogger } from "../observability/logger";
import type { QuoteStore } from "../stores/quote-store";
import { isSmartAccount } from "./account-type";
import type { FeeTierService } from "./fee-tier-service";
import type { SwapAnalyticsService } from "./swap-analytics-service";
import { TokenResolver } from "./token-resolver";

export interface QuoteServiceDeps {
  provider: SwapProvider;
  quoteStore: QuoteStore;
  tokenResolver: TokenResolver;
  analytics: SwapAnalyticsService;
  feeTier: FeeTierService;
}

const HIGH_PRICE_IMPACT_BPS = 300;
const SEVERE_PRICE_IMPACT_BPS = 1000;

export class QuoteService {
  constructor(private readonly deps: QuoteServiceDeps) {}

  async createQuote(
    req: NestQuoteRequest,
    correlationId: string,
    region: SwapRequestContext
  ): Promise<{ quote: NestSwapQuote }> {
    const cfg = getSwapConfig();
    const started = Date.now();

    if (!cfg.enabled) {
      throw new SwapError("SWAP_DISABLED", "Swapping is currently disabled.");
    }

    // 1-2. Chain allowlist.
    if (!isSupportedChainId(req.tokenInChainId) || !isSupportedChainId(req.tokenOutChainId)) {
      throw new SwapError("UNSUPPORTED_CHAIN", "Unsupported chain in swap request.");
    }
    const crossChain = req.tokenInChainId !== req.tokenOutChainId;
    if (crossChain && !cfg.flags.crossChainEnabled) {
      throw new SwapError("UNSUPPORTED_ROUTE", "Cross-chain swaps are not enabled.");
    }

    // 3-4. Token + amount validation.
    const tokenInAddr = normalizeTokenAddress(req.tokenIn);
    const tokenOutAddr = normalizeTokenAddress(req.tokenOut);
    if (req.tradeType !== "EXACT_INPUT") {
      throw new SwapError("UNSUPPORTED_ROUTE", "Only exact-input trades are supported.");
    }

    let amount: bigint;
    try {
      amount = BigInt(req.amount);
    } catch {
      throw new SwapError("INVALID_AMOUNT", "Amount must be a base-unit integer string.");
    }
    if (amount <= BigInt(0)) {
      throw new SwapError("INVALID_AMOUNT", "Amount must be greater than zero.");
    }

    // 6. Reject same token on the same chain.
    if (req.tokenInChainId === req.tokenOutChainId && tokenInAddr.toLowerCase() === tokenOutAddr.toLowerCase()) {
      throw new SwapError("UNSUPPORTED_ROUTE", "Input and output tokens are identical.");
    }

    // 8. Slippage clamp/validation.
    const slippageBps = this.resolveSlippage(req.slippageBps);

    // Region gate A: registry + env extras only, BEFORE ANY I/O, so a refused
    // quote costs no RPC, no backend call and no Uniswap call. Each side is
    // classified on its own chain (cross-chain checks source AND destination).
    assertRegionAllows(
      region,
      { chainId: req.tokenInChainId, address: tokenInAddr, symbol: null, stock: classifyStockToken(req.tokenInChainId, tokenInAddr) },
      { chainId: req.tokenOutChainId, address: tokenOutAddr, symbol: null, stock: classifyStockToken(req.tokenOutChainId, tokenOutAddr) },
      "quote"
    );

    // Resolve token identities.
    const [inRes, outRes] = await Promise.all([
      this.deps.tokenResolver.resolveIdentity(req.tokenInChainId, tokenInAddr),
      this.deps.tokenResolver.resolveIdentity(req.tokenOutChainId, tokenOutAddr),
    ]);
    const tokenIn = inRes.token;
    const tokenOut = outRes.token;
    if (sameToken(tokenIn, tokenOut)) {
      throw new SwapError("UNSUPPORTED_ROUTE", "Input and output tokens are identical.");
    }

    // Region gate B: adds the issuer-codehash detector over bytecode the resolver
    // already fetched (zero extra RPC), before the fee tier, the smart-account
    // check and the provider. An unlisted issuer token is reported whoever asked.
    const inStock = classifyStockToken(tokenIn.chainId, tokenIn.address, inRes.codeHash);
    const outStock = classifyStockToken(tokenOut.chainId, tokenOut.address, outRes.codeHash);
    noteUnlistedStockToken(tokenIn, inStock);
    noteUnlistedStockToken(tokenOut, outStock);
    assertRegionAllows(
      region,
      { chainId: tokenIn.chainId, address: tokenIn.address, symbol: tokenIn.symbol, stock: inStock },
      { chainId: tokenOut.chainId, address: tokenOut.address, symbol: tokenOut.symbol, stock: outStock },
      "quote"
    );

    // 9. Server-side fee policy. Tentative execution kind: cross-chain is CHAINED
    // (no fee); same-chain is CLASSIC/UNISWAPX (integrator fee eligible).
    // The per-wallet tier ($NEST holders pay less) is resolved server-side from
    // on-chain holdings — the client cannot set or influence it.
    const feeTier = await this.deps.feeTier.resolve(req.swapper);
    const tentativeKind: ExecutionKind = crossChain ? "CHAINED" : "CLASSIC";
    const fee = resolveFeePolicy(tentativeKind, feeTier.bps);

    // Smart-contract / EIP-7702 accounts cannot produce Permit2 signatures that
    // Permit2 will validate (EIP-1271 rejects the plain ECDSA signature). For
    // those, on same-chain routes, use Uniswap's proxy-approval flow instead.
    // The proxy flow does not support UniswapX, so it forces AMM routing.
    const permit2Disabled =
      !crossChain && (await isSmartAccount(req.tokenInChainId, req.swapper));
    const allowUniswapX = cfg.flags.uniswapXEnabled && !crossChain && !permit2Disabled;

    // 10. Provider quote.
    let providerQuote;
    try {
      providerQuote = await this.deps.provider.getQuote({
        tokenIn,
        tokenOut,
        tokenInChainId: req.tokenInChainId,
        tokenOutChainId: req.tokenOutChainId,
        amount: req.amount,
        swapper: req.swapper,
        recipient: req.swapper, // v1: output recipient must equal the wallet.
        tradeType: "EXACT_INPUT",
        slippageBps,
        fee,
        allowUniswapX,
        permit2Disabled,
      });
    } catch (e) {
      this.deps.analytics.increment(e instanceof SwapError && e.code === "NO_ROUTE" ? "quote.no_route" : "quote.error");
      throw e;
    }

    // Enforce UniswapX flag server-side.
    if (providerQuote.executionKind === "UNISWAPX" && !cfg.flags.uniswapXEnabled) {
      throw new SwapError("UNSUPPORTED_ROUTE", "UniswapX routes are not enabled.");
    }
    if (providerQuote.executionKind === "CHAINED" && !cfg.flags.crossChainEnabled) {
      throw new SwapError("UNSUPPORTED_ROUTE", "Cross-chain routes are not enabled.");
    }

    // Re-resolve the fee against the ACTUAL execution kind for correct storage/display.
    const finalFee = resolveFeePolicy(providerQuote.executionKind, feeTier.bps);

    const routeKind = routeKindFrom({
      routing: providerQuote.routing,
      sourceChainId: req.tokenInChainId,
      destinationChainId: req.tokenOutChainId,
    });

    const now = Date.now();
    const expiresAt = now + cfg.quoteTtlSeconds * 1000;
    const quoteId = crypto.randomUUID();

    const storedRouteKind: StoredRouteKind =
      providerQuote.executionKind === "CHAINED"
        ? "CHAINED"
        : providerQuote.executionKind === "UNISWAPX"
          ? "UNISWAPX"
          : (providerQuote.routing as StoredRouteKind);

    const stored: StoredSwapQuote = {
      id: quoteId,
      provider: this.deps.provider.name,
      providerQuoteId: providerQuote.providerQuoteId,
      correlationId,
      walletAddress: req.swapper,
      recipient: req.swapper,
      tokenIn,
      tokenOut,
      tokenInChainId: req.tokenInChainId,
      tokenOutChainId: req.tokenOutChainId,
      amountIn: req.amount,
      expectedAmountOut: providerQuote.amountOut,
      minimumAmountOut: providerQuote.minimumAmountOut,
      tradeType: "EXACT_INPUT",
      slippageBps,
      routeKind: storedRouteKind,
      routeProvider: providerQuote.routeProvider,
      requiresPermitSignature: providerQuote.permit !== null,
      permitTypedData: providerQuote.permit,
      permit2Disabled,
      feeMode: finalFee.mode,
      feeBps: finalFee.bps,
      feeRecipient: finalFee.recipient,
      expectedFeeAmount: providerQuote.feeAmount,
      feeToken: providerQuote.feeToken,
      providerPayload: providerQuote.raw,
      stockTokens: { tokenIn: inStock.source, tokenOut: outStock.source },
      createdAt: now,
      expiresAt,
    };
    await this.deps.quoteStore.put(stored);

    const warnings = this.buildWarnings(providerQuote, { crossChain, tokenOut });

    const nestFeeAmount = providerQuote.feeAmount;
    const nestFeeDisplay =
      finalFee.mode === "NO_FEE" || finalFee.bps === 0
        ? "$0.00"
        : `${bpsToPercentString(finalFee.bps)}%`;

    // The integrator fee is taken in whichever token the provider reports (for
    // EXACT_INPUT it is the OUTPUT token), not necessarily tokenIn. Map the
    // provider-reported fee token address to the matching resolved TokenRef so
    // the disclosed amount is labeled and decimal-formatted correctly.
    const feeTokenRef = !nestFeeAmount
      ? undefined
      : providerQuote.feeToken?.toLowerCase() === tokenOut.address.toLowerCase()
        ? tokenOut
        : tokenIn;

    const quote: NestSwapQuote = {
      quoteId,
      expiresAt: new Date(expiresAt).toISOString(),
      tokenIn,
      tokenOut,
      amountIn: req.amount,
      amountOut: providerQuote.amountOut,
      minimumAmountOut: providerQuote.minimumAmountOut,
      formattedAmountIn: formatTokenAmount(req.amount, tokenIn.decimals),
      formattedAmountOut: formatTokenAmount(providerQuote.amountOut, tokenOut.decimals),
      tokenInUsd: providerQuote.tokenInUsd,
      tokenOutUsd: providerQuote.tokenOutUsd,
      exchangeRate: this.exchangeRate(req.amount, tokenIn.decimals, providerQuote.amountOut, tokenOut.decimals),
      priceImpactBps: providerQuote.priceImpactBps,
      routeKind,
      executionKind: providerQuote.executionKind,
      sourceChainId: req.tokenInChainId,
      destinationChainId: req.tokenOutChainId,
      estimatedNetworkCostUsd: providerQuote.estimatedNetworkCostUsd,
      estimatedBridgeCostUsd: providerQuote.estimatedBridgeCostUsd,
      estimatedProviderFeeUsd: providerQuote.estimatedProviderFeeUsd,
      nestFeeBps: finalFee.bps,
      nestFeeAmount,
      nestFeeToken: feeTokenRef,
      nestFeeDisplay,
      estimatedDurationSeconds: providerQuote.estimatedDurationSeconds,
      routeSummary: providerQuote.routeSummary,
      warnings,
    };

    this.deps.analytics.increment("quote.success");
    this.deps.analytics.recordLatency("quote", Date.now() - started);
    this.deps.analytics.recordFee("quoted", nestFeeAmount, providerQuote.feeToken);
    swapLogger.info("quote.created", {
      correlationId,
      quoteId,
      walletAddress: req.swapper,
      tokenInChainId: req.tokenInChainId,
      tokenOutChainId: req.tokenOutChainId,
      routeKind: storedRouteKind,
      provider: this.deps.provider.name,
      durationMs: Date.now() - started,
      feeTier: feeTier.tier,
      feeBps: finalFee.bps,
    });

    return { quote };
  }

  private resolveSlippage(requested?: number): number {
    const cfg = getSwapConfig();
    if (requested === undefined) return cfg.slippage.defaultBps;
    if (!Number.isInteger(requested) || requested <= 0) {
      throw new SwapError("INVALID_SLIPPAGE", "Slippage must be a positive integer (bps).");
    }
    if (requested > cfg.slippage.maxBps) {
      throw new SwapError(
        "INVALID_SLIPPAGE",
        `Slippage exceeds the maximum of ${cfg.slippage.maxBps} bps.`
      );
    }
    return requested;
  }

  private exchangeRate(
    amountIn: string,
    decIn: number,
    amountOut: string,
    decOut: number
  ): string | undefined {
    try {
      const inNum = Number(amountIn) / 10 ** decIn;
      const outNum = Number(amountOut) / 10 ** decOut;
      if (inNum <= 0) return undefined;
      // Display-only rate; never used for on-chain math.
      return (outNum / inNum).toPrecision(6);
    } catch {
      return undefined;
    }
  }

  private buildWarnings(
    providerQuote: { priceImpactBps?: number },
    ctx: { crossChain: boolean; tokenOut: { verified?: boolean; symbol: string } }
  ): SwapWarning[] {
    const warnings: SwapWarning[] = [];
    const impact = providerQuote.priceImpactBps ?? 0;
    if (impact >= SEVERE_PRICE_IMPACT_BPS) {
      warnings.push({
        code: "HIGH_PRICE_IMPACT",
        severity: "DANGER",
        title: "Very high price impact",
        message: `This trade moves the price by about ${(impact / 100).toFixed(2)}%.`,
        requiresAcknowledgement: true,
      });
    } else if (impact >= HIGH_PRICE_IMPACT_BPS) {
      warnings.push({
        code: "ELEVATED_PRICE_IMPACT",
        severity: "WARNING",
        title: "Elevated price impact",
        message: `This trade moves the price by about ${(impact / 100).toFixed(2)}%.`,
        requiresAcknowledgement: false,
      });
    }
    if (ctx.crossChain) {
      warnings.push({
        code: "CROSS_CHAIN_DELAY",
        severity: "INFO",
        title: "Cross-chain transfer",
        message: "Cross-chain trades complete in multiple steps and can take a few minutes.",
        requiresAcknowledgement: false,
      });
    }
    if (ctx.tokenOut.verified === false) {
      warnings.push({
        code: "UNVERIFIED_TOKEN",
        severity: "WARNING",
        title: "Unverified token",
        message: `${ctx.tokenOut.symbol} is not verified. Confirm the contract address before trading.`,
        requiresAcknowledgement: false,
      });
    }
    return warnings;
  }
}
