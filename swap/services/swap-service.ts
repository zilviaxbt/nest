import type {
  AdvancePlanRequest,
  NestExecuteRequest,
  NestQuoteRequest,
  NestSwapConfig,
  NestSwapQuote,
  SubmissionReport,
  SwapExecutionResponse,
  SwapStatusResponse,
} from "@/lib/swap/types";
import { getSwapConfig } from "../config/swap-config";
import { publicSupportedChains } from "../domain/chains";
import { SwapError } from "../domain/errors";
import { bpsToPercentString } from "../domain/fee-policy";
import { isTerminal } from "../domain/swap-status";
import { isValidTxHash } from "../domain/tx-validation";
import type { ApprovalRequirement } from "../provider/swap-provider";
import { swapLogger } from "../observability/logger";
import type { QuoteStore } from "../stores/quote-store";
import type { SwapRepository } from "../stores/swap-repository";
import type { ApprovalService } from "./approval-service";
import type { ChainedPlanService } from "./chained-plan-service";
import type { ExecutionService } from "./execution-service";
import type { FeeTierResult, FeeTierService } from "./fee-tier-service";
import type { QuoteService } from "./quote-service";
import type { ReconciliationService } from "./reconciliation-service";
import type { TransactionStatusService } from "./transaction-status-service";

export interface SwapServiceDeps {
  quoteService: QuoteService;
  approvalService: ApprovalService;
  executionService: ExecutionService;
  chainedPlan: ChainedPlanService;
  reconciliation: ReconciliationService;
  txStatus: TransactionStatusService;
  quoteStore: QuoteStore;
  swapRepository: SwapRepository;
  feeTier: FeeTierService;
}

/**
 * Route-facing facade composing the swap sub-services. Keeps API route handlers
 * thin and consistent.
 */
export class SwapService {
  constructor(private readonly deps: SwapServiceDeps) {}

  getConfig(): NestSwapConfig {
    const cfg = getSwapConfig();
    return {
      enabled: cfg.enabled,
      supportedChains: publicSupportedChains(),
      // Base (Tier 1) fee — what a wallet pays before any $NEST holdings.
      defaultFeeBps: cfg.fee.baseBps,
      defaultFeePercent: bpsToPercentString(cfg.fee.baseBps),
      // The full fee/loyalty tier ladder.
      feeTiers: cfg.fee.tiers.map((t) => ({
        tier: t.tier,
        name: t.name,
        minUsd: t.minUsd,
        bps: t.bps,
        percent: bpsToPercentString(t.bps),
        airdropMultiplier: t.airdropMultiplier,
        stakingMultiplier: t.stakingMultiplier,
      })),
      feeTiersEnabled: !!cfg.fee.nestToken,
      supportedTradeTypes: ["EXACT_INPUT"],
      crossChainEnabled: cfg.flags.crossChainEnabled,
      uniswapXEnabled: cfg.flags.uniswapXEnabled,
      defaultSlippageBps: cfg.slippage.defaultBps,
      maxSlippageBps: cfg.slippage.maxBps,
      featureFlags: cfg.flags,
    };
  }

  /** Resolve the treasury fee tier for a wallet from its $NEST holdings. */
  feeTier(walletAddress?: string | null): Promise<FeeTierResult> {
    return this.deps.feeTier.resolve(walletAddress);
  }

  quote(req: NestQuoteRequest, correlationId: string): Promise<{ quote: NestSwapQuote }> {
    return this.deps.quoteService.createQuote(req, correlationId);
  }

  approval(quoteId: string, walletAddress: `0x${string}`): Promise<ApprovalRequirement> {
    return this.deps.approvalService.getApproval(quoteId, walletAddress);
  }

  execute(req: NestExecuteRequest, correlationId: string): Promise<SwapExecutionResponse> {
    return this.deps.executionService.execute(req, correlationId);
  }

  async advance(req: AdvancePlanRequest): Promise<SwapExecutionResponse> {
    const record = await this.deps.swapRepository.get(req.swapId);
    if (!record) throw new SwapError("QUOTE_NOT_FOUND", "Swap not found.");
    if (record.quoteId !== req.quoteId) {
      throw new SwapError("QUOTE_MISMATCH", "Quote does not match this swap.");
    }
    if (req.transactionHash && !isValidTxHash(req.transactionHash)) {
      throw new SwapError("VALIDATION_ERROR", "Malformed transaction hash.");
    }

    const result = await this.deps.chainedPlan.advance({
      record,
      txHash: req.transactionHash,
      signature: req.signature,
    });
    record.status = result.status;
    await this.deps.swapRepository.update(record);

    // If the plan reports settled, reconcile to a terminal state.
    if (result.action.kind === "COMPLETE") {
      await this.deps.reconciliation.reconcileOne(record);
    }
    return { swapId: record.id, status: result.status, action: result.action, planId: result.planId };
  }

  async status(swapId: string): Promise<SwapStatusResponse> {
    const record = await this.deps.swapRepository.get(swapId);
    if (!record) throw new SwapError("QUOTE_NOT_FOUND", "Swap not found.");

    // Update terminal/settlement state from provider + chain first.
    await this.deps.reconciliation.reconcileOne(record).catch(() => undefined);
    const refreshed = (await this.deps.swapRepository.get(swapId)) ?? record;

    let action: SwapStatusResponse["action"];
    if (refreshed.providerPlanId && !isTerminal(refreshed.status)) {
      try {
        const plan = await this.deps.chainedPlan.refresh(refreshed);
        action = plan.action;
        refreshed.status = plan.status;
        await this.deps.swapRepository.update(refreshed);
      } catch (e) {
        swapLogger.warn("status.plan_refresh_failed", { swapId, code: (e as Error).message });
      }
    }

    return {
      swapId: refreshed.id,
      status: refreshed.status,
      action,
      sourceTransactionHash: refreshed.sourceTransactionHash,
      destinationTransactionHash: refreshed.destinationTransactionHash,
      actualAmountOut: refreshed.actualAmountOut,
      failureCode: refreshed.failureCode,
      failureMessage: refreshed.failureMessage,
    };
  }

  async submission(swapId: string, report: SubmissionReport): Promise<SwapStatusResponse> {
    const record = await this.deps.swapRepository.get(swapId);
    if (!record) throw new SwapError("QUOTE_NOT_FOUND", "Swap not found.");
    if (!isValidTxHash(report.transactionHash)) {
      throw new SwapError("VALIDATION_ERROR", "Malformed transaction hash.");
    }

    // Best-effort RPC verification (sender + chain); the provider remains authority.
    const verification = await this.deps.txStatus.verify(
      report.chainId,
      report.transactionHash,
      record.walletAddress as `0x${string}`
    );

    record.sourceTransactionHash ??= report.transactionHash;
    if (record.status === "AWAITING_SWAP_SIGNATURE" || record.status === "QUOTE_READY") {
      record.status = "SOURCE_TRANSACTION_SUBMITTED";
    }
    await this.deps.swapRepository.update(record);
    swapLogger.info("submission.reported", {
      swapId,
      correlationId: record.correlationId,
      status: record.status,
      code: verification.found ? "rpc_found" : "rpc_pending",
    });

    await this.deps.reconciliation.reconcileOne(record).catch(() => undefined);
    const refreshed = (await this.deps.swapRepository.get(swapId)) ?? record;
    return {
      swapId: refreshed.id,
      status: refreshed.status,
      sourceTransactionHash: refreshed.sourceTransactionHash,
      destinationTransactionHash: refreshed.destinationTransactionHash,
      actualAmountOut: refreshed.actualAmountOut,
      failureCode: refreshed.failureCode,
      failureMessage: refreshed.failureMessage,
    };
  }
}
