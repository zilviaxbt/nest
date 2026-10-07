import type { SwapAction } from "@/lib/swap/actions";
import { keccak256 } from "viem";
import type { NestSwapStatus } from "@/lib/swap/types";
import { SwapError } from "../domain/errors";
import { validateWalletTransaction } from "../domain/tx-validation";
import { validateApprovalTransaction, validatePermitTypedData } from "../domain/action-binding";
import type { NormalizedPlanStep, SwapPlan, SwapProvider } from "../provider/swap-provider";
import type { StoredSwapQuote, SwapRecord } from "../domain/types";
import { swapLogger } from "../observability/logger";
import type { SwapRepository } from "../stores/swap-repository";
import type { SwapAnalyticsService } from "./swap-analytics-service";
import type { TransactionStatusService } from "./transaction-status-service";

export interface ChainedPlanDeps {
  provider: SwapProvider;
  swapRepository: SwapRepository;
  analytics: SwapAnalyticsService;
  txStatus?: TransactionStatusService;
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
    const result = this.toActionResult(plan, record);
    await this.deps.swapRepository.update(record);
    return result;
  }

  async advance(params: {
    record: SwapRecord;
    txHash?: `0x${string}`;
    signature?: `0x${string}`;
    actionId?: string;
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
    const proofKey = params.txHash ?? (params.signature ? keccak256(params.signature) : "");
    if (params.actionId && record.acceptedPlanActions?.[params.actionId] === proofKey) {
      return this.toActionResult(current, record);
    }
    const active = current.steps.find((s) => s.status === "AWAITING_ACTION");
    const issued = (params.actionId ? record.planActions?.[params.actionId] : undefined) ?? record.issuedAction;
    if (!active && (!issued || params.actionId !== issued.id)) {
      // Nothing to advance; return the current derived action (poll/complete).
      return this.toActionResult(current, record);
    }

    if (!issued || params.actionId !== issued.id) {
      throw new SwapError("QUOTE_MISMATCH", "Proof does not match the issued plan step.");
    }
    if (params.txHash) {
      if (issued.kind !== "SEND_TRANSACTION" || params.signature) throw new SwapError("VALIDATION_ERROR", "This step requires a different proof.");
      const proof = await this.deps.txStatus?.verify(issued.chainId, params.txHash,
        record.walletAddress as `0x${string}`, issued.transaction);
      if (!proof?.transactionFound) throw new SwapError("PROVIDER_UNAVAILABLE", "Waiting for the broadcast transaction to appear.");
      if (!proof.matchesAction) throw new SwapError("QUOTE_MISMATCH", "Transaction does not match the issued plan step.");
      if (proof.found && !proof.success) throw new SwapError("TRANSACTION_REVERTED", "The plan transaction reverted.");
    } else if (issued.kind !== "SIGN_TYPED_DATA") {
      throw new SwapError("VALIDATION_ERROR", "This step requires a transaction proof.");
    }

    let plan: SwapPlan;
    if (!active || issued.id !== `${current.planId}:${active.stepIndex}`) {
      // The provider may have accepted the proof before our persistence failed.
      // Recover only from its explicit completion of the exact issued step,
      // after independently binding a transaction proof above.
      const completed = current.steps.find((step) => `${current.planId}:${step.stepIndex}` === issued.id);
      if (completed?.status !== "COMPLETE" && !(!active && completed?.status === "IN_PROGRESS")) {
        throw new SwapError("QUOTE_MISMATCH", "Proof does not match the active plan step.");
      }
      plan = current;
    } else {
      plan = await this.deps.provider.advancePlan({
        planId: record.providerPlanId,
        stepIndex: active.stepIndex,
        txHash: params.txHash,
        signature: params.signature,
      });
      this.deps.analytics.increment("plan.advanced");
    }
    record.acceptedPlanActions = { ...record.acceptedPlanActions, [issued.id]: proofKey };

    if (params.txHash && issued.kind === "SEND_TRANSACTION" && !issued.approval) {
      if (issued.chainId === record.tokenInChainId) record.sourceTransactionHash ??= params.txHash;
      if (issued.chainId === record.tokenOutChainId) record.destinationTransactionHash = params.txHash;
    }
    await this.deps.swapRepository.update(record);

    const result = this.toActionResult(plan, record);
    await this.deps.swapRepository.update(record);
    return result;
  }

  /** Re-fetch the current plan and derive the active action (resume/refresh). */
  async refresh(record: SwapRecord): Promise<PlanActionResult> {
    if (!this.deps.provider.getPlan || !record.providerPlanId) {
      throw new SwapError("PLAN_FAILED", "No active plan to refresh.");
    }
    const plan = await this.deps.provider.getPlan(record.providerPlanId);
    return this.toActionResult(plan, record);
  }

  private toActionResult(plan: SwapPlan, record: SwapRecord): PlanActionResult {
    const swapId = record.id;
    if (plan.steps.length === 0) throw new SwapError("PLAN_FAILED", "Provider returned an empty plan.");
    if (plan.steps.length > 32 || new Set(plan.steps.map((step) => step.stepIndex)).size !== plan.steps.length ||
        plan.steps.some((step) => !Number.isSafeInteger(step.stepIndex) || step.stepIndex < 0)) {
      throw new SwapError("PLAN_FAILED", "Provider returned an invalid or oversized plan.");
    }
    const errored = plan.steps.find((s) => s.status === "STEP_ERROR");
    if (errored) {
      throw new SwapError("PLAN_FAILED", "A step in the cross-chain plan failed.", {
        detail: { stepIndex: errored.stepIndex, stepType: errored.stepType },
      });
    }

    const active = plan.steps.find((s) => s.status === "AWAITING_ACTION");
    if (active && record.acceptedPlanActions?.[`${plan.planId}:${active.stepIndex}`]) {
      return { planId: plan.planId, status: "SOURCE_TRANSACTION_PENDING", action: {
        id: `${plan.planId}:${active.stepIndex}:wait`, swapId, kind: "WAIT_FOR_TRANSACTION",
        chainId: active.chainId ?? record.tokenInChainId, label: "Waiting for the submitted step",
      } };
    }
    if (!active) {
      const allComplete = plan.steps.every((s) => s.status === "COMPLETE");
      if (allComplete) {
        const destination = plan.steps[plan.steps.length - 1];
        if ((destination.tokenOutChainId ?? destination.chainId) !== record.tokenOutChainId) {
          throw new SwapError("PLAN_FAILED", "Plan does not confirm completion on the destination chain.");
        }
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

    const result = {
      planId: plan.planId,
      ...this.stepToAction(active, record, `${plan.planId}:${active.stepIndex}`),
    };
    const prior = record.planActions?.[result.action.id] ?? (record.issuedAction?.id === result.action.id ? record.issuedAction : undefined);
    if (prior && JSON.stringify(prior) !== JSON.stringify(result.action)) {
      throw new SwapError("PLAN_FAILED", "Provider changed an outstanding plan action.");
    }
    record.issuedAction = result.action;
    if (!record.planActions?.[result.action.id] && Object.keys(record.planActions ?? {}).length >= 32) {
      throw new SwapError("PLAN_FAILED", "Provider plan exceeds the supported action count.");
    }
    record.planActions = { ...record.planActions, [result.action.id]: result.action };
    if (result.action.kind === "SEND_TRANSACTION" && !result.action.approval && result.action.chainId === record.tokenInChainId) {
      record.sourceAction ??= result.action;
    }
    return result;
  }

  private stepToAction(
    step: NormalizedPlanStep,
    record: SwapRecord,
    id: string,
  ): { action: SwapAction; status: NestSwapStatus } {
    const swapId = record.id;
    if (step.method === "SEND_TX") {
      if (!step.transaction) {
        throw new SwapError("PLAN_FAILED", "Active plan step is missing its transaction payload.");
      }
      // The transaction's chain is the value being checked, never the expected
      // chain. Missing cross-chain step context must fail closed.
      const chainId = step.chainId ?? step.tokenInChainId ??
        (record.tokenInChainId === record.tokenOutChainId ? record.tokenInChainId : undefined);
      if (!chainId) throw new SwapError("NETWORK_MISMATCH", "Plan step has no independently bound chain.");
      if (chainId !== record.tokenInChainId && chainId !== record.tokenOutChainId) {
        throw new SwapError("NETWORK_MISMATCH", "Plan step targets a chain outside this quote.");
      }
      validateWalletTransaction(step.transaction, chainId);
      const isApproval = /APPROVAL/i.test(step.stepType);
      const approval = isApproval ? validateApprovalTransaction(step.transaction, {
        token: chainId === record.tokenInChainId ? record.tokenIn : record.tokenOut,
        amount: record.quotedAmountIn, permit2Disabled: false,
      }) : undefined;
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
          ...(approval ? { approval: { token: step.transaction.to, ...approval } } : {}),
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
      const chainId = step.chainId ?? step.tokenInChainId ?? record.tokenInChainId;
      if (chainId !== record.tokenInChainId || purpose !== "PERMIT2") {
        throw new SwapError("UNSUPPORTED_ROUTE", "This plan signing protocol is not supported.");
      }
      validatePermitTypedData(step.typedData, { chainId, token: record.tokenIn, amount: record.quotedAmountIn });
      return {
        status: purpose === "PERMIT2" ? "AWAITING_PERMIT_SIGNATURE" : "AWAITING_ORDER_SIGNATURE",
        action: {
          id,
          swapId,
          kind: "SIGN_TYPED_DATA",
          chainId,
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
