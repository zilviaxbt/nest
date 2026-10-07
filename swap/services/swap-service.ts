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
import type { SwapRecord } from "../domain/types";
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
 * Binds a swapId-keyed request to the wallet the record belongs to, and reports
 * whether an authenticated owner was supplied by the route. Routes derive this
 * address from the wallet session, never from a body or query parameter.
 */
function assertRecordWallet(record: SwapRecord, walletAddress?: string): boolean {
  if (!walletAddress) return false;
  if (record.walletAddress.toLowerCase() !== walletAddress.toLowerCase()) {
    throw new SwapError("WALLET_MISMATCH", "This swap belongs to a different wallet.");
  }
  return true;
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
      uniswapXEnabled: false,
      defaultSlippageBps: cfg.slippage.defaultBps,
      maxSlippageBps: cfg.slippage.maxBps,
      featureFlags: { ...cfg.flags, uniswapXEnabled: false },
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

  /** Reconcile every non-terminal record; driven by POST /api/swap/sweep. */
  sweep(limit?: number): Promise<number> {
    return this.deps.reconciliation.sweep(limit);
  }

  async advance(
    req: AdvancePlanRequest,
    walletAddress?: `0x${string}`
  ): Promise<SwapExecutionResponse> {
    const record = await this.deps.swapRepository.get(req.swapId);
    if (!record) throw new SwapError("QUOTE_NOT_FOUND", "Swap not found.");
    if (record.quoteId !== req.quoteId) {
      throw new SwapError("QUOTE_MISMATCH", "Quote does not match this swap.");
    }
    if (!assertRecordWallet(record, walletAddress)) throw new SwapError("WALLET_MISMATCH", "Wallet authorization is required.");
    if (isTerminal(record.status) && record.status !== "COMPLETED") throw new SwapError("PLAN_FAILED", "This swap has already ended.");
    if (!req.completedStepId || (req.completedStepId !== record.issuedAction?.id &&
        !record.planActions?.[req.completedStepId] && !record.acceptedPlanActions?.[req.completedStepId])) {
      throw new SwapError("QUOTE_MISMATCH", "Report does not match the issued plan action.");
    }
    if (req.transactionHash && !isValidTxHash(req.transactionHash)) {
      throw new SwapError("VALIDATION_ERROR", "Malformed transaction hash.");
    }

    const result = await this.deps.chainedPlan.advance({
      record,
      txHash: req.transactionHash,
      signature: req.signature,
      actionId: req.completedStepId,
    });
    if (!isTerminal(record.status)) record.status = result.status;
    await this.deps.swapRepository.update(record);

    // If the plan reports settled, reconcile to a terminal state.
    if (result.action.kind === "COMPLETE") {
      await this.deps.reconciliation.reconcileOne(record);
    }
    return { swapId: record.id, status: record.status,
      action: record.status === "COMPLETED" ? { id: `${record.id}:complete`, swapId: record.id, kind: "COMPLETE", label: "Swap complete" } : result.action,
      planId: result.planId };
  }

  async status(swapId: string, walletAddress?: `0x${string}`): Promise<SwapStatusResponse> {
    const record = await this.deps.swapRepository.get(swapId);
    if (!record) throw new SwapError("QUOTE_NOT_FOUND", "Swap not found.");
    const owned = assertRecordWallet(record, walletAddress);

    // Update terminal/settlement state from provider + chain first.
    await this.deps.reconciliation.reconcileOne(record).catch(() => undefined);
    const refreshed = (await this.deps.swapRepository.get(swapId)) ?? record;

    let action: SwapStatusResponse["action"];
    if (owned && refreshed.providerPlanId && !isTerminal(refreshed.status)) {
      try {
        const plan = await this.deps.chainedPlan.refresh(refreshed);
        action = plan.action;
        refreshed.status = plan.status;
        await this.deps.swapRepository.update(refreshed);
      } catch (e) {
        swapLogger.warn("status.plan_refresh_failed", { swapId, code: (e as Error).message });
      }
    }

    if (!owned) {
      // Settlement detail belongs to the owner: an unauthenticated caller
      // wallet gets progress only, so a leaked swapId discloses no hashes,
      // amounts, or failure detail.
      return {
        swapId: refreshed.id,
        status: refreshed.status,
        failureCode: refreshed.failureCode,
      };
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

  async submission(
    swapId: string,
    report: SubmissionReport,
    walletAddress?: `0x${string}`
  ): Promise<SwapStatusResponse> {
    const record = await this.deps.swapRepository.get(swapId);
    if (!record) throw new SwapError("QUOTE_NOT_FOUND", "Swap not found.");
    const owned = assertRecordWallet(record, walletAddress);
    if (!owned) throw new SwapError("WALLET_MISMATCH", "Wallet authorization is required.");
    if (!isValidTxHash(report.transactionHash)) {
      throw new SwapError("VALIDATION_ERROR", "Malformed transaction hash.");
    }

    const action = record.sourceAction;
    if (!action || report.actionId !== action.id || report.chainId !== record.tokenInChainId || action.chainId !== report.chainId) {
      throw new SwapError("QUOTE_MISMATCH", "Submission does not match the issued swap action.");
    }
    // Bind indexed transactions to the issued action. A newly broadcast hash
    // may be saved pending, but cannot settle until the exact transaction is
    // verified; an unrelated indexed transaction is rejected without pinning it.
    const verification = await this.deps.txStatus.verify(
      record.tokenInChainId,
      report.transactionHash,
      record.walletAddress as `0x${string}`,
      action.transaction,
      { token: record.tokenOut, recipient: record.recipient },
    );
    if (
      verification.transactionFound && !verification.matchesAction
    ) {
      throw new SwapError("QUOTE_MISMATCH", "That transaction does not match the issued swap.", {
        detail: { swapId, from: verification.from },
      });
    }

    if (isTerminal(record.status)) return this.status(swapId, walletAddress);
    if (record.sourceTransactionHash && record.sourceTransactionHash !== report.transactionHash) {
      const previous = await this.deps.txStatus.verify(record.tokenInChainId, record.sourceTransactionHash as `0x${string}`,
        record.walletAddress as `0x${string}`, action.transaction);
      const originalNonce = previous.nonce ?? record.sourceTransactionNonce;
      if (!verification.matchesAction || verification.nonce === undefined ||
          (originalNonce !== undefined && originalNonce !== verification.nonce) || previous.success) {
        throw new SwapError("QUOTE_MISMATCH", "Replacement transaction must match this action and its nonce.");
      }
    }
    record.sourceTransactionHash = report.transactionHash;
    if (verification.nonce !== undefined) record.sourceTransactionNonce = verification.nonce;
    if (verification.found && !verification.success && !isTerminal(record.status)) {
      record.status = "FAILED";
      record.failureCode = "SOURCE_TRANSACTION_REVERTED";
      record.failureMessage = "The swap transaction reverted on-chain.";
    } else if (record.status === "AWAITING_SWAP_SIGNATURE" || record.status === "QUOTE_READY") {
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
    if (!owned) {
      return { swapId: refreshed.id, status: refreshed.status, failureCode: refreshed.failureCode };
    }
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
