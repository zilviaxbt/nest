import { parseUnits } from "viem";
import { SwapError } from "../domain/errors";
import { isNativeAddress } from "../domain/native-token";
import type { ProviderName } from "../domain/types";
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
} from "./swap-provider";

const FAKE_SPENDER = "0x000000000022D473030F116dDEE9F6B43aC78BA3" as const; // Permit2
const FAKE_TARGET = "0x66a9893cC07D91D95644AEDD05D03f95e1dBA8Af" as const; // Universal Router-ish

/**
 * Deterministic in-process provider for local development and tests ONLY.
 *
 * This provider must never be selected in production; `provider-factory` and
 * `swap-config` enforce that. It fabricates routes and therefore must never be
 * mistaken for real execution.
 */
export class MockSwapProvider implements SwapProvider {
  readonly name: ProviderName = "MOCK";

  private plans = new Map<string, SwapPlan>();
  private planCounter = 0;

  constructor() {
    if (process.env.NODE_ENV === "production") {
      throw new Error("MockSwapProvider cannot be constructed in production.");
    }
  }

  async getQuote(input: ProviderQuoteInput): Promise<ProviderQuote> {
    const crossChain = input.tokenInChainId !== input.tokenOutChainId;
    // Deterministic 0.5% "spread" for realism, computed in base units.
    const amountIn = BigInt(input.amount);
    const amountOut = (amountIn * BigInt(995)) / BigInt(1000);
    const minimumAmountOut =
      (amountOut * BigInt(10000 - input.slippageBps)) / BigInt(10000);

    const routing = crossChain ? "CHAINED" : "CLASSIC";
    const nativeInput = isNativeAddress(input.tokenIn.address);

    const feeAmount =
      input.fee.mode === "UNISWAP_INTEGRATOR_FEE"
        ? ((amountIn * BigInt(Math.round(input.fee.bps))) / BigInt(10000)).toString()
        : undefined;

    return {
      providerQuoteId: `mock-quote-${input.tokenInChainId}-${input.tokenOutChainId}`,
      routing,
      executionKind: crossChain ? "CHAINED" : "CLASSIC",
      amountOut: amountOut.toString(),
      minimumAmountOut: minimumAmountOut.toString(),
      priceImpactBps: 12,
      estimatedNetworkCostUsd: "1.20",
      estimatedBridgeCostUsd: crossChain ? "0.85" : undefined,
      estimatedDurationSeconds: crossChain ? 180 : 20,
      feeAmount,
      feeToken: feeAmount ? (input.tokenIn.address as `0x${string}`) : undefined,
      routeProvider: crossChain ? "Across" : undefined,
      routeSummary: crossChain
        ? [
            { label: `${input.tokenIn.symbol} on ${input.tokenInChainId}`, chainId: input.tokenInChainId },
            { label: "Bridge", provider: "Across", kind: "BRIDGE" },
            { label: `${input.tokenOut.symbol} on ${input.tokenOutChainId}`, chainId: input.tokenOutChainId },
          ]
        : [{ label: "CLASSIC swap", chainId: input.tokenInChainId, kind: "CLASSIC" }],
      permit:
        !nativeInput && !crossChain
          ? {
              domain: { name: "Permit2", chainId: input.tokenInChainId },
              types: { PermitSingle: [{ name: "details", type: "PermitDetails" }] },
              values: { spender: FAKE_SPENDER, details: { token: input.tokenIn.address } },
              primaryType: "PermitSingle",
            }
          : null,
      raw: {
        routing,
        quote: {
          quoteId: `mock-quote-${input.tokenInChainId}-${input.tokenOutChainId}`,
          input: { amount: input.amount, token: input.tokenIn.address },
          output: {
            amount: amountOut.toString(),
            token: input.tokenOut.address,
            recipient: input.recipient,
          },
        },
        permitData: null,
      },
    };
  }

  async getApprovalStatus(input: ApprovalStatusInput): Promise<ApprovalRequirement> {
    if (isNativeAddress(input.token)) return { kind: "NONE" };
    return {
      kind: "TRANSACTION",
      chainId: input.chainId,
      token: input.token,
      spender: FAKE_SPENDER,
      unlimited: false,
      transaction: {
        to: input.token,
        data: "0x095ea7b3",
        value: "0",
        chainId: input.chainId,
      },
    };
  }

  async buildExecution(input: BuildExecutionInput): Promise<ExecutionPayload> {
    if (input.quote.routeKind === "UNISWAPX") {
      return {
        kind: "ORDER_SIGNATURE",
        chainId: input.quote.tokenInChainId,
        typedData: {
          domain: { name: "UniswapX", chainId: input.quote.tokenInChainId },
          types: { Order: [{ name: "info", type: "OrderInfo" }] },
          values: { swapper: input.quote.walletAddress },
        },
        orderPayload: { mockOrder: true },
      };
    }
    return {
      kind: "TRANSACTION",
      chainId: input.quote.tokenInChainId,
      transaction: {
        to: FAKE_TARGET,
        data: "0x3593564c",
        value: isNativeAddress(input.quote.tokenIn.address) ? input.quote.amountIn : "0",
        gas: "250000",
        chainId: input.quote.tokenInChainId,
      },
    };
  }

  async submitOrder(_input: SubmitOrderInput): Promise<SubmitOrderResult> {
    void _input;
    return { orderId: `mock-order-${Date.now()}` };
  }

  async createPlan(input: CreatePlanInput): Promise<SwapPlan> {
    const planId = `mock-plan-${++this.planCounter}`;
    const steps: NormalizedPlanStep[] = [
      {
        stepIndex: 0,
        stepType: "BRIDGE",
        method: "SEND_TX",
        payloadType: "TX",
        status: "AWAITING_ACTION",
        chainId: input.quote.tokenInChainId,
        transaction: {
          to: FAKE_TARGET,
          data: "0x3593564c",
          value: isNativeAddress(input.quote.tokenIn.address) ? input.quote.amountIn : "0",
          chainId: input.quote.tokenInChainId,
        },
        provider: "Across",
        estimatedSeconds: 180,
      },
      {
        stepIndex: 1,
        stepType: "CLASSIC",
        method: "SEND_TX",
        payloadType: "TX",
        status: "NOT_READY",
        chainId: input.quote.tokenOutChainId,
        tokenOut: input.quote.tokenOut.address,
        tokenOutChainId: input.quote.tokenOutChainId,
        amountOut: input.quote.expectedAmountOut,
      },
    ];
    const plan: SwapPlan = {
      planId,
      status: "AWAITING_ACTION",
      currentStepIndex: 0,
      expectedOutput: input.quote.expectedAmountOut,
      steps,
    };
    this.plans.set(planId, plan);
    return structuredClone(plan);
  }

  async advancePlan(input: AdvancePlanInput): Promise<SwapPlan> {
    const plan = this.plans.get(input.planId);
    if (!plan) throw new SwapError("PLAN_FAILED", "Unknown plan.");
    const step = plan.steps.find((s) => s.stepIndex === input.stepIndex);
    if (!step) throw new SwapError("PLAN_FAILED", "Unknown plan step.");
    step.status = "COMPLETE";
    const next = plan.steps.find((s) => s.status === "NOT_READY");
    if (next) {
      next.status = "AWAITING_ACTION";
      // Populate a destination transaction for the newly-active step.
      if (!next.transaction && next.chainId) {
        next.transaction = { to: FAKE_TARGET, data: "0x3593564c", value: "0", chainId: next.chainId };
      }
      plan.currentStepIndex = next.stepIndex;
      plan.status = "AWAITING_ACTION";
    } else {
      plan.status = "COMPLETE";
    }
    this.plans.set(input.planId, plan);
    return structuredClone(plan);
  }

  async getPlan(planId: string): Promise<SwapPlan> {
    const plan = this.plans.get(planId);
    if (!plan) throw new SwapError("PLAN_FAILED", "Unknown plan.");
    return structuredClone(plan);
  }

  async getStatus(input: ProviderStatusInput): Promise<ProviderSwapStatus> {
    if (input.kind === "PLAN") {
      const plan = this.plans.get(input.id);
      if (!plan) return { rawStatus: "unknown", settled: false, failed: false };
      const settled = plan.steps.every((s) => s.status === "COMPLETE");
      return {
        rawStatus: plan.status,
        settled,
        failed: plan.steps.some((s) => s.status === "STEP_ERROR"),
        destinationTransactionHash: settled ? `0x${"ab".repeat(32)}` : undefined,
        actualAmountOut: settled ? plan.expectedOutput : undefined,
      };
    }
    return {
      rawStatus: "SUCCESS",
      settled: true,
      failed: false,
      sourceTransactionHash: input.id,
      destinationTransactionHash: input.id,
    };
  }

  /** Test helper: seed a base-unit amount from a decimal for readable fixtures. */
  static toBaseUnits(amount: string, decimals: number): string {
    return parseUnits(amount, decimals).toString();
  }
}
