import type { RouteSummaryStep } from "@/lib/swap/types";
import type { TypedDataPayload, WalletTransactionRequest } from "@/lib/swap/actions";
import { SwapError, isSwapError } from "../../domain/errors";
import { executionKindFromRouting, type ProviderRouting } from "../../domain/route-kind";
import { isNativeAddress } from "../../domain/native-token";
import type {
  AdvancePlanInput,
  ApprovalRequirement,
  ApprovalStatusInput,
  BuildExecutionInput,
  CreatePlanInput,
  ExecutionPayload,
  NormalizedPlanStep,
  ProviderQuote,
  ProviderQuoteInput,
  ProviderStatusInput,
  ProviderSwapStatus,
  SubmitOrderInput,
  SubmitOrderResult,
  SwapPlan,
  SwapProvider,
} from "../swap-provider";
import type { ProviderName } from "../../domain/types";
import { UniswapClient } from "./uniswap-client";
import { validateQuoteEcho } from "./quote-integrity";
import {
  checkApprovalResponseSchema,
  orderResponseSchema,
  orderStatusResponseSchema,
  planResponseSchema,
  quoteResponseSchema,
  swapResponseSchema,
  swapStatusResponseSchema,
  transactionRequestSchema,
  permitDataSchema,
  planStepSchema,
  type RawPlanStep,
  type RawTransactionRequest,
} from "./uniswap-schemas";

function normalizeTx(raw: RawTransactionRequest): WalletTransactionRequest {
  const data = raw.data;
  if (data !== undefined && data !== "" && !/^0x[0-9a-fA-F]*$/.test(data)) {
    throw new SwapError("SIMULATION_FAILED", "Provider returned malformed transaction data.");
  }
  return {
    to: raw.to as `0x${string}`,
    data: (data && data !== "" ? data : undefined) as `0x${string}` | undefined,
    value: raw.value,
    gas: raw.gasLimit ?? raw.gas,
    chainId: raw.chainId,
  };
}

function toTypedData(raw: unknown): TypedDataPayload {
  const parsed = permitDataSchema.parse(raw);
  return {
    domain: parsed.domain,
    types: parsed.types,
    values: parsed.values,
    primaryType: (parsed as Record<string, unknown>).primaryType as string | undefined,
  };
}

function firstDefined(...values: (string | undefined)[]): string | undefined {
  return values.find((v) => v !== undefined && v !== "");
}

const ERC20_APPROVE_SELECTOR = "0x095ea7b3";
const UINT256_MAX = (BigInt(1) << BigInt(256)) - BigInt(1);

/**
 * Decodes the real spender and allowance from an ERC-20 `approve(address,uint256)`
 * calldata. The approval transaction's `to` is the token itself, so the spender
 * (Permit2 or the approval proxy) must be read from the calldata for an accurate
 * user-facing disclosure.
 */
function decodeApprove(
  data?: string
): { spender: `0x${string}`; unlimited: boolean } | undefined {
  if (!data || !data.toLowerCase().startsWith(ERC20_APPROVE_SELECTOR) || data.length < 138) {
    return undefined;
  }
  const spender = `0x${data.slice(34, 74)}` as `0x${string}`;
  let unlimited = false;
  try {
    unlimited = BigInt(`0x${data.slice(74, 138)}`) >= UINT256_MAX;
  } catch {
    unlimited = false;
  }
  return { spender, unlimited };
}

/**
 * True when a `/swap` failure is a pre-flight simulation / gas-estimation error
 * (e.g. the Permit2 allowance isn't mined yet), which is safe to retry without
 * simulation because the wallet estimates gas itself before the user signs.
 */
function isPreflightSimulationFailure(e: unknown): boolean {
  if (!isSwapError(e)) return false;
  const detail = e.detail as { upstreamMessage?: string } | undefined;
  const text = `${detail?.upstreamMessage ?? ""} ${e.message}`.toLowerCase();
  return /failed_to_estimate_gas|transfer_from_failed|failed to fetch gas|simulate transaction/.test(
    text
  );
}

/**
 * Uniswap Trading API implementation of the SwapProvider boundary.
 * All Uniswap-specific request/response shapes are confined to this module.
 */
export class UniswapSwapProvider implements SwapProvider {
  readonly name: ProviderName = "UNISWAP";

  constructor(private readonly client: UniswapClient) {}

  async getQuote(input: ProviderQuoteInput): Promise<ProviderQuote> {
    const nativeInput = isNativeAddress(input.tokenIn.address);
    const useErc20Eth = nativeInput && input.allowUniswapX;

    const body: Record<string, unknown> = {
      tokenIn: input.tokenIn.address,
      tokenOut: input.tokenOut.address,
      tokenInChainId: input.tokenInChainId,
      tokenOutChainId: input.tokenOutChainId,
      type: "EXACT_INPUT",
      amount: input.amount,
      swapper: input.swapper,
      recipient: input.recipient,
      slippageTolerance: input.slippageBps / 100,
      permitAmount: "EXACT",
    };
    if (input.fee.mode === "UNISWAP_INTEGRATOR_FEE" && input.fee.recipient) {
      // The gateway expects `integratorFees` as an ARRAY whose element uses the
      // key `bips` (not `bps`). The singular `integratorFee`/`bps` shape shown in
      // some docs is silently ignored, so the fee would never reach the treasury.
      body.integratorFees = [{ bips: input.fee.bps, recipient: input.fee.recipient }];
    }
    // This gateway's routingPreference enum is [BEST_PRICE, FASTEST]; the legacy
    // "CLASSIC" value is rejected. Use BEST_PRICE and, when UniswapX is disabled,
    // constrain to on-chain AMM protocols so no Dutch/UniswapX route is returned.
    body.routingPreference = "BEST_PRICE";
    if (!input.allowUniswapX) {
      body.protocols = ["V2", "V3", "V4"];
    }

    const headers: Record<string, string> = {};
    if (useErc20Eth) headers["x-erc20eth-enabled"] = "true";
    if (input.permit2Disabled) headers["x-permit2-disabled"] = "true";

    const json = await this.client.post<unknown>("/quote", body, {
      retryable: true,
      headers: Object.keys(headers).length ? headers : undefined,
    });
    const parsed = quoteResponseSchema.parse(json);
    const routing = parsed.routing as ProviderRouting;
    const q = parsed.quote;
    if (routing === "BRIDGE" ||
        ((input.tokenInChainId !== input.tokenOutChainId) !== (routing === "CHAINED"))) {
      throw new SwapError("UNSUPPORTED_ROUTE", "Cross-chain trades require a chained provider plan.");
    }
    const echo = validateQuoteEcho(parsed, { tokenIn: input.tokenIn.address, tokenOut: input.tokenOut.address,
      amount: input.amount, sourceChainId: input.tokenInChainId, destinationChainId: input.tokenOutChainId,
      recipient: input.recipient, fee: input.fee });

    const minimumAmountOut = firstDefined(q.minAmountOut, q.minimumAmountOut);

    return {
      providerQuoteId: q.quoteId,
      routing,
      executionKind: executionKindFromRouting(routing),
      amountOut: echo.amountOut,
      minimumAmountOut,
      priceImpactBps: q.priceImpact !== undefined ? Math.round(q.priceImpact * 100) : undefined,
      estimatedNetworkCostUsd: firstDefined(q.gasFeeUSD, q.gasUseEstimateUSD),
      estimatedBridgeCostUsd: q.bridgeFeeUSD,
      estimatedDurationSeconds: q.estimatedTime,
      feeAmount: echo.feeAmount,
      feeToken: echo.feeAmount ? input.tokenOut.address as `0x${string}` : undefined,
      routeProvider: routing === "CHAINED" ? "Across" : undefined,
      routeSummary: this.buildRouteSummary(routing, input),
      permit: parsed.permitData ? toTypedData(parsed.permitData) : null,
      raw: json,
    };
  }

  private buildRouteSummary(
    routing: ProviderRouting,
    input: ProviderQuoteInput
  ): RouteSummaryStep[] {
    if (routing === "CHAINED") {
      return [
        { label: `${input.tokenIn.symbol} on ${input.tokenInChainId}`, chainId: input.tokenInChainId },
        { label: "Bridge", provider: "Across", kind: "BRIDGE" },
        { label: `${input.tokenOut.symbol} on ${input.tokenOutChainId}`, chainId: input.tokenOutChainId },
      ];
    }
    if (routing === "BRIDGE") {
      return [{ label: "Bridge", provider: "Across", kind: "BRIDGE" }];
    }
    return [{ label: `${routing} swap`, chainId: input.tokenInChainId, kind: routing }];
  }

  async getApprovalStatus(input: ApprovalStatusInput): Promise<ApprovalRequirement> {
    if (isNativeAddress(input.token)) {
      return { kind: "NONE" };
    }
    const json = await this.client.post<unknown>(
      "/check_approval",
      {
        walletAddress: input.owner,
        token: input.token,
        amount: input.amount,
        chainId: input.chainId,
      },
      {
        retryable: true,
        headers: input.permit2Disabled ? { "x-permit2-disabled": "true" } : undefined,
      }
    );
    const parsed = checkApprovalResponseSchema.parse(json);
    if (!parsed.approval) return { kind: "NONE" };
    const tx = normalizeTx(parsed.approval);
    // The approval tx targets the token contract; the real spender (Permit2 or
    // the approval proxy) and the allowance are encoded in the approve calldata.
    const decoded = decodeApprove(tx.data);
    return {
      kind: "TRANSACTION",
      chainId: input.chainId,
      transaction: tx,
      token: input.token,
      spender: decoded?.spender ?? tx.to,
      unlimited: decoded?.unlimited ?? input.permit2Disabled === true,
    };
  }

  async buildExecution(input: BuildExecutionInput): Promise<ExecutionPayload> {
    const raw = input.quote.providerPayload;
    const parsed = quoteResponseSchema.parse(raw);
    const expectedKind = input.quote.routeKind === "UNISWAPX" ? "UNISWAPX" : executionKindFromRouting(input.quote.routeKind);
    if (parsed.routing === "BRIDGE" || executionKindFromRouting(parsed.routing) !== expectedKind) {
      throw new SwapError("QUOTE_MISMATCH", "Stored provider routing does not match this swap.");
    }
    validateQuoteEcho(parsed, { tokenIn: input.quote.tokenIn.address, tokenOut: input.quote.tokenOut.address,
      amount: input.quote.amountIn, sourceChainId: input.quote.tokenInChainId, destinationChainId: input.quote.tokenOutChainId,
      recipient: input.quote.recipient, fee: { mode: input.quote.feeMode, bps: input.quote.feeBps, recipient: input.quote.feeRecipient } });

    if (input.quote.routeKind === "UNISWAPX") {
      const orderTypedData = parsed.permitData
        ? toTypedData(parsed.permitData)
        : (() => {
            throw new SwapError(
              "ORDER_FAILED",
              "Provider did not return an order to sign for this UniswapX route."
            );
          })();
      return {
        kind: "ORDER_SIGNATURE",
        chainId: input.quote.tokenInChainId,
        typedData: orderTypedData,
        orderPayload: parsed.quote,
      };
    }

    if (parsed.permitData && !input.permitSignature) {
      throw new SwapError("APPROVAL_REQUIRED", "A Permit2 signature is required for this swap.");
    }

    const permit2Disabled = input.quote.permit2Disabled === true;
    const postSwap = async (simulate: boolean) => {
      const body: Record<string, unknown> = {
        quote: parsed.quote,
        simulateTransaction: simulate,
        refreshGasPrice: true,
      };
      if (parsed.permitData) {
        body.permitData = parsed.permitData;
        body.signature = input.permitSignature;
      }
      const json = await this.client.post<unknown>("/swap", body, {
        retryable: false,
        headers: permit2Disabled ? { "x-permit2-disabled": "true" } : undefined,
      });
      return swapResponseSchema.parse(json);
    };

    let swap: ReturnType<typeof swapResponseSchema.parse>;
    try {
      swap = await postSwap(input.simulate);
    } catch (e) {
      // The provider simulates against live chain state. Before the Permit2 /
      // ERC-20 allowance is mined this routinely fails with FAILED_TO_ESTIMATE_GAS
      // / TRANSFER_FROM_FAILED (surfaced as a 404 we'd otherwise report as
      // NO_ROUTE). The wallet performs its own estimation at signing time, so
      // fall back to building the transaction without server-side simulation.
      if (input.simulate && isPreflightSimulationFailure(e)) {
        swap = await postSwap(false);
      } else {
        throw e;
      }
    }

    const tx = normalizeTx(swap.swap);
    if (!tx.data) {
      throw new SwapError("SIMULATION_FAILED", "Provider returned an empty swap transaction.");
    }
    return { kind: "TRANSACTION", chainId: tx.chainId, transaction: tx };
  }

  async submitOrder(input: SubmitOrderInput): Promise<SubmitOrderResult> {
    const nativeInput = isNativeAddress(input.quote.tokenIn.address);
    const json = await this.client.post<unknown>(
      "/order",
      { quote: input.orderPayload, signature: input.signature },
      {
        retryable: false,
        headers: nativeInput ? { "x-erc20eth-enabled": "true" } : undefined,
      }
    );
    const parsed = orderResponseSchema.parse(json);
    const orderId = parsed.orderId ?? parsed.orderHash;
    if (!orderId) {
      throw new SwapError("ORDER_FAILED", "Provider did not return an order id.");
    }
    return { orderId };
  }

  async createPlan(input: CreatePlanInput): Promise<SwapPlan> {
    const parsed = quoteResponseSchema.parse(input.quote.providerPayload);
    if (parsed.routing !== "CHAINED" || input.quote.routeKind !== "CHAINED" || input.quote.tokenInChainId === input.quote.tokenOutChainId) {
      throw new SwapError("QUOTE_MISMATCH", "Stored provider routing does not match this chained swap.");
    }
    validateQuoteEcho(parsed, { tokenIn: input.quote.tokenIn.address, tokenOut: input.quote.tokenOut.address,
      amount: input.quote.amountIn, sourceChainId: input.quote.tokenInChainId, destinationChainId: input.quote.tokenOutChainId,
      recipient: input.quote.recipient, fee: { mode: input.quote.feeMode, bps: input.quote.feeBps, recipient: input.quote.feeRecipient } });
    const json = await this.client.post<unknown>(
      "/plan",
      { routing: "CHAINED", quote: parsed.quote },
      { retryable: false }
    );
    return this.mapPlan(planResponseSchema.parse(json));
  }

  async advancePlan(input: AdvancePlanInput): Promise<SwapPlan> {
    const proof = input.txHash ? { txHash: input.txHash } : { signature: input.signature };
    const json = await this.client.patch<unknown>(
      `/plan/${encodeURIComponent(input.planId)}`,
      { steps: [{ stepIndex: input.stepIndex, proof }] },
      { retryable: false }
    );
    return this.mapPlan(planResponseSchema.parse(json));
  }

  async getPlan(planId: string): Promise<SwapPlan> {
    const json = await this.client.get<unknown>(
      `/plan/${encodeURIComponent(planId)}?forceRefresh=true`,
      { retryable: true }
    );
    return this.mapPlan(planResponseSchema.parse(json));
  }

  private mapPlan(raw: ReturnType<typeof planResponseSchema.parse>): SwapPlan {
    return {
      planId: raw.planId,
      status: raw.status,
      currentStepIndex: raw.currentStepIndex,
      expectedOutput: raw.expectedOutput,
      steps: raw.steps.map((s) => this.mapStep(s)),
    };
  }

  private mapStep(step: RawPlanStep): NormalizedPlanStep {
    const method = step.method as NormalizedPlanStep["method"];
    const payloadType = step.payloadType as NormalizedPlanStep["payloadType"];
    const status = step.status as NormalizedPlanStep["status"];

    let transaction: WalletTransactionRequest | undefined;
    let typedData: TypedDataPayload | undefined;

    if (step.payload !== undefined && step.payload !== null) {
      if (payloadType === "TX") {
        const tx = transactionRequestSchema.safeParse(step.payload);
        if (tx.success) transaction = normalizeTx(tx.data);
      } else if (payloadType === "EIP_712") {
        const td = permitDataSchema.safeParse(step.payload);
        if (td.success) typedData = toTypedData(td.data);
      }
    }

    return {
      stepIndex: step.stepIndex,
      stepType: step.stepType ?? "UNKNOWN",
      method,
      payloadType,
      status,
      chainId: step.chainId,
      tokenInChainId: step.tokenInChainId,
      transaction,
      typedData,
      tokenOut: step.tokenOut,
      tokenOutChainId: step.tokenOutChainId,
      amountOut: step.amountOut,
      provider: step.provider,
      estimatedSeconds: step.estimatedTime,
    };
  }

  async getStatus(input: ProviderStatusInput): Promise<ProviderSwapStatus> {
    if (input.kind === "PLAN") {
      const json = await this.client.get<unknown>(
        `/plan/${encodeURIComponent(input.id)}?forceRefresh=true`,
        { retryable: true }
      );
      const plan = planResponseSchema.parse(json);
      const failed = plan.steps.some((s) => s.status === "STEP_ERROR");
      const allComplete =
        plan.steps.length > 0 && plan.steps.every((s) => s.status === "COMPLETE");
      const destinationChainId = plan.steps.at(-1)?.tokenOutChainId ?? plan.steps.at(-1)?.chainId;
      const lastComplete = [...plan.steps].reverse().find((s) => s.status === "COMPLETE");
      const destinationStep = [...plan.steps]
        .reverse()
        .find((s) => this.stepTxHash(s) && s.status === "COMPLETE");
      return {
        rawStatus: plan.status,
        settled: allComplete && destinationChainId !== undefined && destinationChainId === input.destinationChainId,
        failed,
        destinationChainId,
        destinationTransactionHash: this.stepTxHash(destinationStep),
        actualAmountOut: lastComplete?.actualAmountOut,
      };
    }

    if (input.kind === "ORDER") {
      const json = await this.client.get<unknown>(
        `/orders?orderId=${encodeURIComponent(input.id)}`,
        { retryable: true }
      );
      const parsed = orderStatusResponseSchema.parse(json);
      const order = parsed.orders?.[0];
      const raw = order?.orderStatus ?? order?.status ?? "unknown";
      return {
        rawStatus: raw,
        settled: ["filled", "success", "succeeded", "completed"].includes(raw.trim().toLowerCase()),
        failed: ["cancelled", "canceled", "expired", "error", "failed"].includes(raw.trim().toLowerCase()),
        sourceTransactionHash: order?.txHash,
        destinationTransactionHash: order?.txHash,
      };
    }

    // SWAP (on-chain AMM tx) status.
    const chainParam = input.chainId ? `&chainId=${input.chainId}` : "";
    const json = await this.client.get<unknown>(
      `/swaps?txHashes=${encodeURIComponent(input.id)}${chainParam}`,
      { retryable: true }
    );
    const parsed = swapStatusResponseSchema.parse(json);
    const swap = parsed.swaps?.[0];
    const raw = swap?.status ?? parsed.status ?? "unknown";
    return {
      rawStatus: raw,
      settled: ["success", "succeeded", "filled", "completed"].includes(raw.trim().toLowerCase()),
      failed: ["failed", "failure", "reverted", "expired", "error", "cancelled", "canceled"].includes(raw.trim().toLowerCase()),
      sourceTransactionHash: swap?.txHash ?? input.id,
      destinationTransactionHash: swap?.txHash,
    };
  }

  private stepTxHash(step: RawPlanStep | NormalizedPlanStep | undefined): string | undefined {
    if (!step) return undefined;
    const payload = (step as RawPlanStep).payload;
    if (payload && typeof payload === "object" && "txHash" in payload) {
      const h = (payload as { txHash?: unknown }).txHash;
      if (typeof h === "string") return h;
    }
    return undefined;
  }
}

/** Re-exported for tests that need to normalize a raw step directly. */
export { planStepSchema };
