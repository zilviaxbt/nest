import type { SwapAction } from "@/lib/swap/actions";
import type { NestSwapStatus } from "@/lib/swap/types";
import { SwapError } from "../domain/errors";
import { validateWalletTransaction } from "../domain/tx-validation";
import type { NormalizedPlanStep, SwapPlan, SwapProvider } from "../provider/swap-provider";
import type { StoredSwapQuote, SwapRecord } from "../domain/types";
import { swapLogger } from "../observability/logger";
import type { SwapRepository } from "../stores/swap-repository";
import type { SwapAnalyticsService } from "./swap-analytics-service";

export interface ChainedPlanDeps {
  provider: SwapProvider;
  swapRepository: SwapRepository;
  analytics: SwapAnalyticsService;
}

export interface PlanActionResult {
  action: SwapAction;
  status: NestSwapStatus;
  planId: string;
}

/**
 * Orchestrates Uniswap chained-action plans. Executes the ordered plan supplied
 * by the provider; never fabricates or flattens bridge steps. Completion is only
 * declared when the provider marks the destination step COMPLETE.
 */
export class ChainedPlanService {
  constructor(private readonly deps: ChainedPlanDeps) {}

  async begin(quote: StoredSwapQuote, record: SwapRecord): Promise<PlanActionResult> {
    if (!this.deps.provider.createPlan) {
      throw new SwapError("UNSUPPORTED_ROUTE", "Provider does not support chained plans.");
    }
    const plan = await this.deps.provider.createPlan({ quote });
    record.providerPlanId = plan.planId;
    await this.deps.swapRepository.update(record);
    swapLogger.info("plan.created", {
      correlationId: record.correlationId,
      swapId: record.id,
      planId: plan.planId,
      routeKind: record.routeKind,
    });
    return this.toActionResult(plan, record.id);
  }

  async advance(params: {
    record: SwapRecord;
    txHash?: `0x${string}`;
    signature?: `0x${string}`;
  }): Promise<PlanActionResult> {
    const { record } = params;
    if (!this.deps.provider.advancePlan || !this.deps.provider.getPlan || !record.providerPlanId) {
      throw new SwapError("PLAN_FAILED", "No active plan to advance.");
    }
    if (!params.txHash && !params.signature) {
      throw new SwapError("VALIDATION_ERROR", "A transaction hash or signature is required.");
    }

    // Determine the active step from server-side plan state rather than trusting
    // a client-supplied index. The provider also validates the proof itself.
    const current = await this.deps.provider.getPlan(record.providerPlanId);
    const active = current.steps.find((s) => s.status === "AWAITING_ACTION");
    if (!active) {
      // Nothing to advance; return the current derived action (poll/complete).
      return this.toActionResult(current, record.id);
    }

    const plan = await this.deps.provider.advancePlan({
      planId: record.providerPlanId,
      stepIndex: active.stepIndex,
      txHash: params.txHash,
      signature: params.signature,
    });
    this.deps.analytics.increment("plan.advanced");

    if (params.txHash) {
      // Track the most recent source/destination hash on the record.
      record.sourceTransactionHash ??= params.txHash;
      record.destinationTransactionHash = params.txHash;
    }
    await this.deps.swapRepository.update(record);

    return this.toActionResult(plan, record.id);
  }

  /** Re-fetch the current plan and derive the active action (resume/refresh). */
  async refresh(record: SwapRecord): Promise<PlanActionResult> {
    if (!this.deps.provider.getPlan || !record.providerPlanId) {
      throw new SwapError("PLAN_FAILED", "No active plan to refresh.");
    }
    const plan = await this.deps.provider.getPlan(record.providerPlanId);
    return this.toActionResult(plan, record.id);
  }

  private toActionResult(plan: SwapPlan, swapId: string): PlanActionResult {
    const errored = plan.steps.find((s) => s.status === "STEP_ERROR");
    if (errored) {
      throw new SwapError("PLAN_FAILED", "A step in the cross-chain plan failed.", {
        detail: { stepIndex: errored.stepIndex, stepType: errored.stepType },
      });
    }

    const active = plan.steps.find((s) => s.status === "AWAITING_ACTION");
    if (!active) {
      const allComplete = plan.steps.every((s) => s.status === "COMPLETE");
      if (allComplete) {
        return {
          planId: plan.planId,
          status: "DESTINATION_TRANSACTION_CONFIRMED",
          action: { id: crypto.randomUUID(), swapId, kind: "COMPLETE", label: "Swap complete" },
        };
      }
      // A step is IN_PROGRESS — tell the client to poll.
      const inProgress = plan.steps.find((s) => s.status === "IN_PROGRESS");
      return {
        planId: plan.planId,
        status: inProgress?.stepType === "BRIDGE" ? "BRIDGE_PENDING" : "SOURCE_TRANSACTION_PENDING",
        action:
          inProgress?.stepType === "BRIDGE"
            ? {
                id: crypto.randomUUID(),
                swapId,
                kind: "WAIT_FOR_BRIDGE",
                label: "Bridging to destination chain",
                provider: inProgress.provider,
                estimatedSeconds: inProgress.estimatedSeconds,
              }
            : {
                id: crypto.randomUUID(),
                swapId,
                kind: "WAIT_FOR_TRANSACTION",
                label: "Waiting for confirmation",
                chainId: inProgress?.chainId ?? 0,
              },
      };
    }

    return {
      planId: plan.planId,
      ...this.stepToAction(active, swapId),
    };
  }

  private stepToAction(
    step: NormalizedPlanStep,
    swapId: string
  ): { action: SwapAction; status: NestSwapStatus } {
    const id = crypto.randomUUID();
    if (step.method === "SEND_TX") {
      if (!step.transaction) {
        throw new SwapError("PLAN_FAILED", "Active plan step is missing its transaction payload.");
      }
      const chainId = step.chainId ?? step.transaction.chainId;
      validateWalletTransaction(step.transaction, chainId);
      const isBridge = step.stepType === "BRIDGE";
      return {
        status: isBridge ? "SOURCE_TRANSACTION_SUBMITTED" : "AWAITING_SWAP_SIGNATURE",
        action: {
          id,
          swapId,
          kind: "SEND_TRANSACTION",
          chainId,
          label: this.stepLabel(step),
          transaction: step.transaction,
        },
      };
    }

    if (step.method === "SIGN_MSG") {
      if (!step.typedData) {
        throw new SwapError("PLAN_FAILED", "Active plan step is missing its typed data payload.");
      }
      const purpose = /APPROVAL|PERMIT/i.test(step.stepType)
        ? "PERMIT2"
        : /ORDER|DUTCH|UNISWAPX|PRIORITY/i.test(step.stepType)
          ? "ORDER"
          : "SWAP";
      return {
        status: purpose === "PERMIT2" ? "AWAITING_PERMIT_SIGNATURE" : "AWAITING_ORDER_SIGNATURE",
        action: {
          id,
          swapId,
          kind: "SIGN_TYPED_DATA",
          chainId: step.chainId ?? 0,
          purpose,
          label: this.stepLabel(step),
          typedData: step.typedData,
        },
      };
    }

    throw new SwapError("UNSUPPORTED_ROUTE", `Unsupported plan step method: ${step.method}`);
  }

  private stepLabel(step: NormalizedPlanStep): string {
    switch (step.stepType) {
      case "APPROVAL_TXN":
      case "APPROVAL":
        return "Approve token";
      case "BRIDGE":
        return `Bridge via ${step.provider ?? "provider"}`;
      case "CLASSIC":
        return "Confirm swap";
      default:
        return "Confirm action";
    }
  }
}
