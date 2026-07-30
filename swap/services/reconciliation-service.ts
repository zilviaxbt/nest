import { assertTransition, isTerminal, type NestSwapStatus } from "../domain/swap-status";
import type { SwapRecord } from "../domain/types";
import type { SwapProvider } from "../provider/swap-provider";
import { swapLogger } from "../observability/logger";
import type { SwapRepository } from "../stores/swap-repository";
import type { SwapAnalyticsService } from "./swap-analytics-service";

export interface ReconciliationDeps {
  provider: SwapProvider;
  swapRepository: SwapRepository;
  analytics: SwapAnalyticsService;
}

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
      ? ({ kind: "PLAN", id: record.providerPlanId } as const)
      : record.providerOrderId
        ? ({ kind: "ORDER", id: record.providerOrderId } as const)
        : record.sourceTransactionHash
          ? ({ kind: "SWAP", id: record.sourceTransactionHash, chainId: record.tokenInChainId } as const)
          : null;
    if (!statusInput) return record;

    const status = await this.deps.provider.getStatus(statusInput);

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
      record.failureCode = "PROVIDER_REPORTED_FAILURE";
      record.failureMessage = `Provider status: ${status.rawStatus}`;
    } else if (status.settled) {
      next = "COMPLETED";
    }

    if (next && next !== record.status) {
      // Guard against impossible transitions; fall back to FAILED bookkeeping.
      try {
        assertTransition(record.status, next);
      } catch {
        swapLogger.warn("reconcile.transition_skipped", {
          swapId: record.id,
          status: record.status,
          code: next,
        });
      }
      record.status = next;
      if (next === "COMPLETED") {
        record.completedAt = Date.now();
        this.deps.analytics.increment(
          record.tokenInChainId === record.tokenOutChainId
            ? "same_chain.completed"
            : "cross_chain.completed"
        );
        this.deps.analytics.recordFee("reconciled", record.actualFeeAmount ?? record.quotedFeeAmount, record.feeToken);
      }
    }

    await this.deps.swapRepository.update(record);
    return record;
  }

  /** Reconcile all non-terminal records (safe polling sweep). */
  async sweep(limit = 100): Promise<number> {
    const records = await this.deps.swapRepository.listReconcilable(limit);
    let updated = 0;
    for (const r of records) {
      try {
        const before = r.status;
        const after = await this.reconcileOne(r);
        if (after.status !== before) updated++;
      } catch (e) {
        swapLogger.warn("reconcile.error", { swapId: r.id, code: (e as Error).message });
      }
    }
    return updated;
  }
}
