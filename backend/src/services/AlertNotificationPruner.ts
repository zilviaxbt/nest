import type {
  IAlertLinkCodeRepository,
  IAlertNotificationRepository,
  IAlertOutboxRepository,
} from "../database/repositories/PgAlertsRepositories";
import type { ILifecycle, ILogger } from "../interfaces";
import { BackgroundWork } from "../lifecycle/BackgroundWork";

/**
 * Link codes (expired or consumed) are kept this long past that point, so a
 * Telegram update the poller re-reads after a restart still finds its code
 * and answers "expired"/"used" rather than "unknown".
 */
export const LINK_CODE_KEEP_PAST_EXPIRY_SEC = 86_400;

/**
 * Settled (sent/dropped) outbox rows are kept a week — the window an operator
 * reads `last_error` in after a flip or an incident. The inbox row is the
 * durable record of a fire; this table is a queue, not a log.
 */
export const OUTBOX_FINISHED_RETENTION_SEC = 7 * 86_400;

/** The delivery tables the pruner also drains (link codes, settled outbox rows). */
export interface AlertDeliveryPruneTargets {
  readonly linkCodes: Pick<IAlertLinkCodeRepository, "pruneExpiredChunk">;
  readonly outbox: Pick<IAlertOutboxRepository, "pruneFinishedChunk">;
  /**
   * The DEX live-lag gate (indexer/dexLivePriority isDexLiveTailBehind):
   * true ⇒ skip the delivery drains this pass; they are retried next pass.
   * A gate that throws counts as behind.
   */
  readonly liveTailBehind?: () => Promise<boolean>;
}

/**
 * Enforces alert-inbox retention (docs/nest-alerts-architecture.md §3): a hard
 * age cap (`ALERTS_RETENTION_DAYS`) plus a newest-N-per-owner cap
 * (`ALERTS_RETENTION_PER_OWNER`) on alert_notifications, and the same age cap
 * on alert_fires_dedup — the dedup table grows with every tx-backed fire
 * attempt and nothing else ever deletes its rows (rule deletion aside).
 *
 * Dropping an old dedup row is safe: the evaluator is forward-only, so the only
 * window it can ever re-visit is the current in-flight one (crash before the
 * watermark write) — minutes old at most, never anywhere near the retention
 * horizon.
 *
 * It also sweeps the rules its own deletes strand. A SPENT one-shot (fired ⇒
 * self-disabled) is invisible in the Active list and reachable ONLY through its
 * inbox row, so once retention takes that row the rule can never be deleted by
 * anyone — while still counting against the 30-per-wallet cap. The pruner made
 * that orphan, so the pruner clears it, in the same pass and last, after the
 * deletes that create them.
 *
 * SwapPruner pattern: rolling interval, chunked deletes that yield the event
 * loop between bounded transactions, staggered first run, unref'd timers,
 * `stop()` flips the running flag mid-drain.
 *
 * With `delivery` it also drains expired/consumed Telegram link codes and
 * settled outbox rows on their own fixed horizons (above), in the same bounded
 * chunks, and only while the DEX live-lag gate passes. Those run whenever the
 * pruner runs; with both retention knobs at 0 the pruner — and they — are off.
 */
export class AlertNotificationPruner implements ILifecycle {
  private readonly logger: ILogger;
  private readonly intervalMs = 15 * 60_000; // every 15 minutes
  // Rows deleted per bounded transaction. The inbox is orders of magnitude
  // smaller than the swap table, so a modest chunk keeps each delete short
  // while still draining any backlog across a few passes.
  private readonly chunkSize = 5_000;
  private running = false;
  private pruning = false;
  private timer: NodeJS.Timeout | undefined;
  private first: NodeJS.Timeout | undefined;
  /** The prune in flight, for stop() to wait on. */
  private readonly background = new BackgroundWork();

  constructor(
    private readonly notifications: IAlertNotificationRepository,
    private readonly retentionDays: number,
    private readonly retentionPerOwner: number,
    logger: ILogger,
    private readonly delivery?: AlertDeliveryPruneTargets,
  ) {
    this.logger = logger.child("alert-pruner");
  }

  public async start(): Promise<void> {
    if (this.retentionDays <= 0 && this.retentionPerOwner <= 0) {
      this.logger.info("disabled (ALERTS_RETENTION_DAYS=0 and ALERTS_RETENTION_PER_OWNER=0)");
      return;
    }
    this.running = true;
    this.background.reset();
    this.logger.info("started", {
      retentionDays: this.retentionDays,
      retentionPerOwner: this.retentionPerOwner,
    });
    this.timer = setInterval(() => this.background.run(() => this.prune()), this.intervalMs);
    this.timer.unref?.();
    // Delay the first prune so it never competes with startup warm-up.
    this.first = setTimeout(() => this.background.run(() => this.prune()), 5 * 60_000);
    this.first.unref?.();
  }

  /** Resolves once the prune in flight has finished its chunk; the drain ends there. */
  public async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    if (this.first) {
      clearTimeout(this.first);
      this.first = undefined;
    }
    await this.background.settle();
  }

  private async prune(): Promise<void> {
    if (!this.running || this.pruning) return;
    this.pruning = true;
    try {
      const nowSec = Math.floor(Date.now() / 1000);
      let byAge = 0;
      let dedup = 0;
      let byCap = 0;
      if (this.retentionDays > 0) {
        const cutoff = nowSec - this.retentionDays * 86_400;
        byAge = await this.drain((chunk) => this.notifications.pruneByAgeChunk(cutoff, chunk));
        // Dedup rows age out on the same horizon — see the class comment for
        // why an old dedup row can never be needed again.
        dedup = await this.drain((chunk) =>
          this.notifications.pruneDedupByAgeChunk(cutoff, chunk),
        );
      }
      if (this.retentionPerOwner > 0) {
        byCap = await this.drain((chunk) =>
          this.notifications.pruneByOwnerCapChunk(this.retentionPerOwner, chunk),
        );
      }
      // Last, and unconditional: a spent one-shot whose last notification just
      // went above is unreachable from this instant on, whichever knob took it.
      // Owner-agnostic — a global sweep, not per-wallet housekeeping.
      const spentRules = await this.drain((chunk) =>
        this.notifications.pruneSpentOneShotRulesChunk(chunk),
      );
      let linkCodes = 0;
      let outbox = 0;
      if (this.delivery && !(await this.deliveryGated())) {
        const { linkCodes: codes, outbox: queue } = this.delivery;
        const codeCutoff = nowSec - LINK_CODE_KEEP_PAST_EXPIRY_SEC;
        linkCodes = await this.drain((chunk) => codes.pruneExpiredChunk(codeCutoff, chunk));
        const outboxCutoff = nowSec - OUTBOX_FINISHED_RETENTION_SEC;
        outbox = await this.drain((chunk) => queue.pruneFinishedChunk(outboxCutoff, chunk));
      }
      if (byAge + dedup + byCap + spentRules + linkCodes + outbox > 0) {
        this.logger.info("Pruned alert retention overflow", {
          byAge,
          byOwnerCap: byCap,
          dedup,
          spentRules,
          linkCodes,
          outbox,
          retentionDays: this.retentionDays,
          retentionPerOwner: this.retentionPerOwner,
        });
      }
    } catch (err) {
      this.background.logFailure(this.logger, "warn", "Alert prune failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.pruning = false;
    }
  }

  /** True when the delivery drains must yield to the DEX live tail this pass. */
  private async deliveryGated(): Promise<boolean> {
    const gate = this.delivery?.liveTailBehind;
    if (!gate) return false;
    try {
      return await gate();
    } catch (err) {
      this.logger.debug("Live-lag probe failed — delivery drains wait a pass", {
        error: err instanceof Error ? err.message : String(err),
      });
      return true;
    }
  }

  /**
   * Drain one delete shape in bounded chunks, yielding the event loop between
   * transactions so a backlog can never stall live work (SwapPruner pattern).
   */
  private async drain(deleteChunk: (chunkSize: number) => Promise<number>): Promise<number> {
    let removed = 0;
    for (;;) {
      if (!this.running) break;
      const n = await deleteChunk(this.chunkSize);
      removed += n;
      if (n < this.chunkSize) break;
      // Release the write lock and let the event loop run other work.
      await new Promise((resolve) => setImmediate(resolve));
    }
    return removed;
  }
}
