import { canTransition, isTerminal, type NestSwapStatus } from "../domain/swap-status";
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
   * Reconcile all non-terminal records (safe polling sweep). Nothing invokes this
   * on a timer yet, so records currently only advance while a client polls
   * `status` — a scheduler must call it (see `SwapService.sweep`).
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
}
