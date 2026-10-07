import { canTransition, isTerminal, type NestSwapStatus } from "../domain/swap-status";
import type { SwapRecord } from "../domain/types";
import type { ProviderSwapStatus, SwapProvider } from "../provider/swap-provider";
import { swapLogger } from "../observability/logger";
import type { SwapRepository } from "../stores/swap-repository";
import type { SwapAnalyticsService } from "./swap-analytics-service";
import type { TransactionStatusService } from "./transaction-status-service";

export interface ReconciliationDeps {
  provider: SwapProvider;
  swapRepository: SwapRepository;
  analytics: SwapAnalyticsService;
  /** Used as a Nest-side trust anchor when the provider status API lags. */
  txStatus?: TransactionStatusService;
}

/** How long a record with nothing to reconcile against is kept open. */
const ABANDON_AFTER_MS = 30 * 60_000;

/**
 * Derives final swap outcomes from provider + chain state.
 *
 * A cross-chain trade is NEVER marked complete on source confirmation alone —
 * only when the provider marks the destination step complete. The interface is
 * background-job compatible (`reconcileOne`, `sweep`) but runs via safe polling
 * using the existing runtime; no queue system is claimed.
 */
export class ReconciliationService {
  constructor(private readonly deps: ReconciliationDeps) {}

  async reconcileOne(record: SwapRecord): Promise<SwapRecord> {
    if (isTerminal(record.status)) return record;

    const statusInput = record.providerPlanId
      ? ({ kind: "PLAN", id: record.providerPlanId, destinationChainId: record.tokenOutChainId } as const)
      : record.providerOrderId
        ? ({ kind: "ORDER", id: record.providerOrderId } as const)
        : record.sourceTransactionHash
          ? ({ kind: "SWAP", id: record.sourceTransactionHash, chainId: record.tokenInChainId } as const)
          : null;
    if (!statusInput) return record;

    let status = await this.deps.provider.getStatus(statusInput);
    if (statusInput.kind === "PLAN" && status.settled && status.destinationChainId !== record.tokenOutChainId) {
      return record;
    }

    // Same-chain classic/wrap/unwrap: provider indexing can lag well past the
    // on-chain receipt. When Nest has an RPC for the source chain, treat a
    // successful receipt as settlement so the UI does not stick on pending.
    if (statusInput.kind === "SWAP") {
      // Provider status cannot authenticate an arbitrary client-reported hash.
      const verified = await this.sameChainRpcFallback(record, status);
      if (!verified) return record;
      status = verified;
    }

    if (status.sourceTransactionHash) {
      record.sourceTransactionHash ??= status.sourceTransactionHash;
    }
    if (status.destinationTransactionHash) {
      record.destinationTransactionHash = status.destinationTransactionHash;
    }
    if (status.actualAmountOut) {
      record.actualAmountOut = status.actualAmountOut;
    }

    let next: NestSwapStatus | null = null;
    if (status.failed) {
      next = "FAILED";
    } else if (status.settled) {
      next = "COMPLETED";
    }

    if (next && next !== record.status) {
      if (!canTransition(record.status, next)) {
        // The provider disagrees with our recorded state. Keep the record as it
        // is — applying the transition anyway would defeat the state machine.
        swapLogger.warn("reconcile.transition_skipped", {
          swapId: record.id,
          status: record.status,
          code: next,
        });
      } else {
        record.status = next;
        if (next === "FAILED") {
          record.failureCode = "PROVIDER_REPORTED_FAILURE";
          record.failureMessage = `Provider status: ${status.rawStatus}`;
        }
        if (next === "COMPLETED") {
          record.completedAt = Date.now();
          // Same-chain: destination hash is the source tx when the provider
          // never surfaces a separate one.
          if (
            record.tokenInChainId === record.tokenOutChainId &&
            record.sourceTransactionHash &&
            !record.destinationTransactionHash
          ) {
            record.destinationTransactionHash = record.sourceTransactionHash;
          }
          this.deps.analytics.increment(
            record.tokenInChainId === record.tokenOutChainId
              ? "same_chain.completed"
              : "cross_chain.completed"
          );
          this.deps.analytics.recordFee("reconciled", record.actualFeeAmount ?? record.quotedFeeAmount, record.feeToken);
        }
      }
    }

    await this.deps.swapRepository.update(record);
    return record;
  }

  /**
   * Reconcile all non-terminal records (safe polling sweep). Without it, records
   * only advance while a client polls `status`, so a user who closes the tab
   * mid-swap leaves one open forever. Driven by an external scheduler through
   * `SwapService.sweep` → POST /api/swap/sweep; Next.js has no in-process timer
   * this could hang off, and a request handler is the wrong place for one.
   */
  async sweep(limit = 100): Promise<number> {
    const records = await this.deps.swapRepository.listReconcilable(limit);
    let updated = 0;
    for (const r of records) {
      try {
        const before = r.status;
        const after = (await this.retireAbandoned(r)) ?? (await this.reconcileOne(r));
        if (after.status !== before) updated++;
      } catch (e) {
        swapLogger.warn("reconcile.error", { swapId: r.id, code: (e as Error).message });
      }
    }
    return updated;
  }

  /**
   * A record with no provider handle has nothing to reconcile against — the
   * wallet walked away before broadcasting — so it would otherwise stay
   * non-terminal and be re-listed by every sweep forever. Returns null when the
   * record is still the sweep's business.
   */
  private async retireAbandoned(record: SwapRecord): Promise<SwapRecord | null> {
    const hasHandle =
      !!record.providerPlanId || !!record.providerOrderId || !!record.sourceTransactionHash;
    if (hasHandle || Date.now() - record.updatedAt < ABANDON_AFTER_MS) return null;

    record.status = canTransition(record.status, "CANCELLED") ? "CANCELLED" : "FAILED";
    record.failureCode = "ABANDONED_BEFORE_BROADCAST";
    record.failureMessage = "No transaction or signature was ever submitted for this swap.";
    await this.deps.swapRepository.update(record);
    swapLogger.info("reconcile.abandoned", { swapId: record.id, status: record.status });
    return record;
  }

  /**
   * For same-chain AMM swaps, a successful source receipt is settlement.
   * Cross-chain / plan / order flows must keep waiting on the provider.
   */
  private async sameChainRpcFallback(
    record: SwapRecord,
    status: ProviderSwapStatus
  ): Promise<ProviderSwapStatus | null> {
    if (!this.deps.txStatus) return null;
    if (record.tokenInChainId !== record.tokenOutChainId) return null;
    if (record.providerPlanId || record.providerOrderId) return null;
    const hash = record.sourceTransactionHash;
    if (!hash?.startsWith("0x")) return null;
    if (!record.sourceAction || record.sourceAction.chainId !== record.tokenInChainId) return null;

    const verification = await this.deps.txStatus.verify(
      record.tokenInChainId,
      hash as `0x${string}`,
      record.walletAddress as `0x${string}`,
      record.sourceAction.transaction,
      { token: record.tokenOut, recipient: record.recipient },
    );
    if (!verification.matchesAction || !verification.found) return null;

    if (!verification.success) {
      return {
        ...status,
        rawStatus: "rpc_reverted",
        settled: false,
        failed: true,
        sourceTransactionHash: hash,
        destinationTransactionHash: hash,
      };
    }

    swapLogger.info("reconcile.rpc_settled", {
      swapId: record.id,
      status: record.status,
      code: "rpc_receipt",
    });
    return {
      ...status,
      rawStatus: status.rawStatus === "unknown" ? "rpc_success" : status.rawStatus,
      settled: true,
      failed: false,
      sourceTransactionHash: hash,
      destinationTransactionHash: hash,
      actualAmountOut: verification.actualAmountOut,
    };
  }
}
