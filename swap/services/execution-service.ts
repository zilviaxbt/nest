import type { SwapAction } from "@/lib/swap/actions";
import type { NestExecuteRequest, SwapExecutionResponse } from "@/lib/swap/types";
import { SwapError } from "../domain/errors";
import { assertFeeIntegrity } from "../domain/fee-policy";
import { executionKindFromRouting } from "../domain/route-kind";
import { validateWalletTransaction } from "../domain/tx-validation";
import type { StoredSwapQuote, SwapRecord } from "../domain/types";
import type { SwapProvider } from "../provider/swap-provider";
import { swapLogger } from "../observability/logger";
import type { QuoteStore } from "../stores/quote-store";
import type { SwapRepository } from "../stores/swap-repository";
import type { ChainedPlanService } from "./chained-plan-service";
import type { SwapAnalyticsService } from "./swap-analytics-service";

export interface ExecutionServiceDeps {
  provider: SwapProvider;
  quoteStore: QuoteStore;
  swapRepository: SwapRepository;
  chainedPlan: ChainedPlanService;
  analytics: SwapAnalyticsService;
}

/**
 * Turns a stored quote into the next normalized wallet action, after verifying
 * ownership, expiry, single-use, fee integrity, and chain/token/recipient. The
 * browser-supplied quote payload is never trusted — everything is reloaded from
 * the server-stored quote.
 */
export class ExecutionService {
  constructor(private readonly deps: ExecutionServiceDeps) {}

  async execute(
    req: NestExecuteRequest,
    correlationId: string
  ): Promise<SwapExecutionResponse> {
    const quote = await this.deps.quoteStore.get(req.quoteId);
    if (!quote) {
      throw new SwapError("QUOTE_NOT_FOUND", "Quote not found or expired.");
    }

    // Ownership.
    if (quote.walletAddress.toLowerCase() !== req.walletAddress.toLowerCase()) {
      throw new SwapError("WALLET_MISMATCH", "This quote belongs to a different wallet.");
    }
    // Expiry.
    if (Date.now() > quote.expiresAt) {
      throw new SwapError("QUOTE_EXPIRED", "Quote has expired. Please request a new quote.");
    }
    // Single-use.
    if (quote.consumedAt) {
      throw new SwapError("QUOTE_ALREADY_USED", "This quote has already been used.");
    }

    // Fee integrity against current server policy.
    const executionKind =
      quote.routeKind === "CHAINED"
        ? "CHAINED"
        : quote.routeKind === "UNISWAPX"
          ? "UNISWAPX"
          : executionKindFromRouting(quote.routeKind);
    assertFeeIntegrity(
      { feeMode: quote.feeMode, feeBps: quote.feeBps, feeRecipient: quote.feeRecipient },
      executionKind
    );

    // Recipient must equal the connected wallet (v1 policy).
    if (quote.recipient.toLowerCase() !== req.walletAddress.toLowerCase()) {
      throw new SwapError("WALLET_MISMATCH", "Output recipient must be the connected wallet.");
    }

    // Classic ERC-20 routes may need an on-chain approval before the swap: either
    // an ERC-20 approve to Permit2 (default flow) or to the approval proxy
    // (proxy-approval flow used for smart-contract / EIP-7702 accounts). Surface
    // it as the first action WITHOUT consuming the quote; the client broadcasts
    // it, waits for it to mine, and re-calls execute. Native input needs none.
    // Skip once a permit signature has been provided (approval already handled).
    if (executionKind === "CLASSIC" && !req.permitSignature) {
      const approval = await this.deps.provider.getApprovalStatus({
        chainId: quote.tokenInChainId,
        token: quote.tokenIn.address as `0x${string}`,
        owner: req.walletAddress,
        amount: quote.amountIn,
        permit2Disabled: quote.permit2Disabled,
      });
      if (approval.kind === "TRANSACTION") {
        return {
          swapId: quote.id,
          status: "AWAITING_APPROVAL_SIGNATURE",
          action: {
            id: crypto.randomUUID(),
            swapId: quote.id,
            kind: "SEND_TRANSACTION",
            chainId: approval.chainId,
            label: `Approve ${quote.tokenIn.symbol}`,
            transaction: approval.transaction,
            approval: {
              token: approval.token,
              spender: approval.spender,
              unlimited: approval.unlimited,
            },
          },
        };
      }
    }

    // Classic ERC-20 routes that need a Permit2 signature return the typed data
    // to sign FIRST, without consuming the quote (the client re-calls execute
    // with the signature). Only terminal actions consume the quote.
    if (
      executionKind === "CLASSIC" &&
      quote.requiresPermitSignature &&
      !req.permitSignature &&
      quote.permitTypedData
    ) {
      return {
        swapId: quote.id,
        status: "AWAITING_PERMIT_SIGNATURE",
        action: {
          id: crypto.randomUUID(),
          swapId: quote.id,
          kind: "SIGN_TYPED_DATA",
          chainId: quote.tokenInChainId,
          purpose: "PERMIT2",
          label: "Sign token permit",
          typedData: quote.permitTypedData,
        },
      };
    }

    // Consume the quote now that we are producing a terminal action.
    const now = Date.now();
    await this.deps.quoteStore.markConsumed(quote.id, now);

    const record = this.createRecord(quote, correlationId, now);
    await this.deps.swapRepository.create(record);

    let result: SwapExecutionResponse;
    if (executionKind === "CHAINED") {
      const plan = await this.deps.chainedPlan.begin(quote, record);
      record.status = plan.status;
      await this.deps.swapRepository.update(record);
      result = { swapId: record.id, status: plan.status, action: plan.action, planId: plan.planId };
    } else if (executionKind === "UNISWAPX") {
      result = await this.buildOrderAction(quote, record);
    } else {
      result = await this.buildClassicAction(quote, record, req.permitSignature);
    }

    this.deps.analytics.increment("execution.built");
    swapLogger.info("execution.built", {
      correlationId,
      swapId: record.id,
      quoteId: quote.id,
      routeKind: quote.routeKind,
      status: result.status,
      provider: this.deps.provider.name,
    });
    return result;
  }

  private async buildClassicAction(
    quote: StoredSwapQuote,
    record: SwapRecord,
    permitSignature?: `0x${string}`
  ): Promise<SwapExecutionResponse> {
    const payload = await this.deps.provider.buildExecution({
      quote,
      permitSignature,
      simulate: true,
    });
    if (payload.kind !== "TRANSACTION") {
      throw new SwapError("INTERNAL_ERROR", "Expected a transaction for this route.");
    }
    validateWalletTransaction(payload.transaction, payload.chainId);
    record.status = "AWAITING_SWAP_SIGNATURE";
    await this.deps.swapRepository.update(record);

    const action: SwapAction = {
      id: crypto.randomUUID(),
      swapId: record.id,
      kind: "SEND_TRANSACTION",
      chainId: payload.chainId,
      label: quote.routeKind === "WRAP" ? "Confirm wrap" : quote.routeKind === "UNWRAP" ? "Confirm unwrap" : "Confirm swap",
      transaction: payload.transaction,
    };
    return { swapId: record.id, status: "AWAITING_SWAP_SIGNATURE", action };
  }

  private async buildOrderAction(
    quote: StoredSwapQuote,
    record: SwapRecord
  ): Promise<SwapExecutionResponse> {
    const payload = await this.deps.provider.buildExecution({ quote, simulate: false });
    if (payload.kind !== "ORDER_SIGNATURE") {
      throw new SwapError("INTERNAL_ERROR", "Expected an order signature for this route.");
    }
    record.status = "AWAITING_ORDER_SIGNATURE";
    await this.deps.swapRepository.update(record);

    const action: SwapAction = {
      id: crypto.randomUUID(),
      swapId: record.id,
      kind: "SIGN_TYPED_DATA",
      chainId: payload.chainId,
      purpose: "ORDER",
      label: "Sign order",
      typedData: payload.typedData,
    };
    return { swapId: record.id, status: "AWAITING_ORDER_SIGNATURE", action };
  }

  private createRecord(
    quote: StoredSwapQuote,
    correlationId: string,
    now: number
  ): SwapRecord {
    return {
      id: crypto.randomUUID(),
      provider: quote.provider,
      quoteId: quote.id,
      correlationId,
      walletAddress: quote.walletAddress,
      recipient: quote.recipient,
      tokenInChainId: quote.tokenInChainId,
      tokenOutChainId: quote.tokenOutChainId,
      tokenIn: quote.tokenIn.address,
      tokenOut: quote.tokenOut.address,
      quotedAmountIn: quote.amountIn,
      quotedAmountOut: quote.expectedAmountOut,
      minimumAmountOut: quote.minimumAmountOut,
      routeKind: quote.routeKind,
      routeProvider: quote.routeProvider,
      feeMode: quote.feeMode,
      feeBps: quote.feeBps,
      quotedFeeAmount: quote.expectedFeeAmount,
      feeToken: quote.feeToken,
      feeRecipient: quote.feeRecipient,
      status: "QUOTE_READY",
      createdAt: now,
      updatedAt: now,
    };
  }
}
