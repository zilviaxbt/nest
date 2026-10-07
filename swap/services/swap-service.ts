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
import type { SwapRequestContext } from "../domain/region-policy";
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
 * whether ownership was in fact asserted.
 *
 * The address is asserted by the caller, not proven by a signature: it raises the
 * bar from "holds the swap id" to "holds the swap id AND knows its owner", and
 * stops one swap's report being aimed at another. A full wallet session
 * (`requireWalletSession`) is the stronger answer and the swap client should move
 * to it, but the swap flow has never had one, so it cannot be required here
 * without locking out every existing client.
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

  // `region` is the requester's country, built per request by the route from the
  // edge header (app/api/swap/_lib/region.ts). Required on every method that can
  // price or build a trade; plan advance and status are deliberately not gated.
  quote(
    req: NestQuoteRequest,
    correlationId: string,
    region: SwapRequestContext
  ): Promise<{ quote: NestSwapQuote }> {
    return this.deps.quoteService.createQuote(req, correlationId, region);
  }

  approval(
    quoteId: string,
    walletAddress: `0x${string}`,
    region: SwapRequestContext
  ): Promise<ApprovalRequirement> {
    return this.deps.approvalService.getApproval(quoteId, walletAddress, region);
  }

  execute(
    req: NestExecuteRequest,
    correlationId: string,
    region: SwapRequestContext
  ): Promise<SwapExecutionResponse> {
    return this.deps.executionService.execute(req, correlationId, region);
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
    assertRecordWallet(record, walletAddress);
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

  async status(swapId: string, walletAddress?: `0x${string}`): Promise<SwapStatusResponse> {
    const record = await this.deps.swapRepository.get(swapId);
    if (!record) throw new SwapError("QUOTE_NOT_FOUND", "Swap not found.");
    const owned = assertRecordWallet(record, walletAddress);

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

    if (!owned) {
      // Settlement detail belongs to the owner: a caller who has not asserted the
      // wallet gets progress only, so a leaked swapId discloses no hashes,
      // amounts, or failure detail.
      return {
        swapId: refreshed.id,
        status: refreshed.status,
        action,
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
    if (!isValidTxHash(report.transactionHash)) {
      throw new SwapError("VALIDATION_ERROR", "Malformed transaction hash.");
    }

    // RPC verification (sender + chain); the provider remains the settlement
    // authority. A hash reported the instant it is broadcast is normally not mined
    // yet, so absence of a receipt cannot be a rejection — but where a receipt
    // DOES exist it decides: another sender's transaction is refused outright, and
    // a reverted one fails the swap instead of being recorded as progress.
    const verification = await this.deps.txStatus.verify(
      report.chainId,
      report.transactionHash,
      record.walletAddress as `0x${string}`
    );
    if (
      verification.found &&
      verification.from &&
      verification.from.toLowerCase() !== record.walletAddress.toLowerCase()
    ) {
      throw new SwapError("WALLET_MISMATCH", "That transaction was sent by a different wallet.", {
        detail: { swapId, from: verification.from },
      });
    }

    record.sourceTransactionHash ??= report.transactionHash;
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
