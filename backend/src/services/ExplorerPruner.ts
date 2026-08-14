import type { IExplorerRepositories } from "../database/repositories/explorer";
import { META_BALANCES_COVERED_FROM } from "../database/repositories/explorer";
import type { ILifecycle, ILogger } from "../interfaces";

/**
 * Enforces a retention window on the explorer's append-only history tables:
 * logs, token_transfers, native_transfers and transactions.
 *
 * These four tables have NO other pruning path, and on this sub-second-block
 * chain they grow by tens of GB per day — left alone they simply fill the
 * volume. Retention is safe because the self-hosted archive node holds full
 * history to genesis: every pruned row is re-derivable, so the window
 * (`EXPLORER_RETENTION_DAYS`, 0 = disabled) is a disk knob, not a data-loss
 * decision.
 *
 * Per-table windows: logs and both transfer tables keep the base window;
 * transactions keep `EXPLORER_TX_RETENTION_MULTIPLIER`x it (default 2x) —
 * they are the most user-visible rows (address history, tx pages), so they
 * outlive the logs/transfers derived from them. An old tx page past the base
 * window therefore renders without its logs/transfers; that asymmetry is the
 * design, not a bug.
 *
 * BALANCE CAVEAT: token_balances are maintained INCREMENTALLY from
 * token_transfers (each insert applies its delta), so pruning transfer HISTORY
 * is safe for balances — but any future full re-seed (backfillBalances
 * recomputes from the surviving transfer rows) would need an archive
 * re-backfill of transfers first, or it silently shrinks every balance.
 * Pruning also breaks the PK-novelty gate the delta path relies on: a
 * re-ingested old transfer whose row was pruned looks new again. So after a
 * pass fully drains logs + token_transfers, the pruner records the cutoff as
 * `balances:covered_from` — the delta path skips balance writes below it (and
 * NftBackfiller stops deriving below it, where the logs are gone).
 *
 * SwapPruner pattern: rolling interval, chunked deletes that yield the event
 * loop between bounded transactions, staggered first run, unref'd timers,
 * `stop()` flips the running flag mid-drain. The FIRST enable against a grown
 * deployment drains months of backlog this way — expect it to run for hours in
 * `pruneBatchRows` chunks; that is the designed behavior, not a hang.
 */
export class ExplorerPruner implements ILifecycle {
  private readonly logger: ILogger;
  private running = false;
  private pruning = false;
  private timer: NodeJS.Timeout | undefined;
  private firstRun: NodeJS.Timeout | undefined;

  constructor(
    private readonly explorer: IExplorerRepositories,
    /** Days to keep logs/token_transfers/native_transfers. 0 disables the pruner. */
    private readonly retentionDays: number,
    /** Transactions keep retentionDays x this (min 1 — never shorter than the base). */
    private readonly txRetentionMultiplier: number,
    /** Rows deleted per bounded transaction (chunk of the drain loop). */
    private readonly batchRows: number,
    /** Prune pass cadence (ms). */
    private readonly intervalMs: number,
    logger: ILogger,
  ) {
    this.logger = logger.child("explorer-pruner");
  }

  public async start(): Promise<void> {
    if (this.retentionDays <= 0) {
      this.logger.info("disabled (EXPLORER_RETENTION_DAYS=0)");
      return;
    }
    this.running = true;
    this.logger.info("started", {
      retentionDays: this.retentionDays,
      txRetentionMultiplier: this.txRetentionMultiplier,
      batchRows: this.batchRows,
      intervalMs: this.intervalMs,
    });
    // Delay the first pass so it never competes with startup warm-up (schema
    // apply + cold-start catch-up). The interval only starts ticking after it —
    // unlike SwapPruner's fixed 15m cadence, this interval is short enough that
    // a plain setInterval would fire before the delayed first pass.
    this.firstRun = setTimeout(() => {
      this.firstRun = undefined;
      void this.prune();
      this.timer = setInterval(() => void this.prune(), this.intervalMs);
      this.timer.unref?.();
    }, 5 * 60_000);
    this.firstRun.unref?.();
  }

  public async stop(): Promise<void> {
    this.running = false;
    if (this.firstRun) {
      clearTimeout(this.firstRun);
      this.firstRun = undefined;
    }
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private async prune(): Promise<void> {
    if (!this.running || this.pruning) return;
    this.pruning = true;
    try {
      const nowSec = Math.floor(Date.now() / 1000);
      const baseCutoff = nowSec - this.retentionDays * 86_400;
      // Multiplier may be fractional (e.g. 1.5); floor keeps the cutoff integral.
      const txCutoff = nowSec - Math.floor(this.retentionDays * this.txRetentionMultiplier * 86_400);
      // Largest table first so a pass cut short by shutdown still reclaimed the
      // most disk. Tables are independent (no FKs), so order is free to choose.
      const logs = await this.drain((chunk) => this.explorer.logs.pruneOlderThanChunk(baseCutoff, chunk));
      const tokenTransfers = await this.drain((chunk) =>
        this.explorer.tokenTransfers.pruneOlderThanChunk(baseCutoff, chunk),
      );
      // Both delta-feeding tables fully drained to the cutoff (not cut short by
      // stop()): everything below it is now unrecoverable through PK novelty,
      // so advance the coverage watermark the balance path and NftBackfiller
      // gate on. Monotonic max — a pass never moves coverage backwards.
      if (this.running && logs.complete && tokenTransfers.complete) {
        const prev = (await this.explorer.meta.getNumber(META_BALANCES_COVERED_FROM)) ?? 0;
        if (baseCutoff > prev) {
          await this.explorer.meta.setNumber(META_BALANCES_COVERED_FROM, baseCutoff);
        }
      }
      const nativeTransfers = await this.drain((chunk) =>
        this.explorer.nativeTransfers.pruneOlderThanChunk(baseCutoff, chunk),
      );
      const transactions = await this.drain((chunk) =>
        this.explorer.transactions.pruneOlderThanChunk(txCutoff, chunk),
      );
      if (logs.removed + tokenTransfers.removed + nativeTransfers.removed + transactions.removed > 0) {
        this.logger.info("Pruned explorer history", {
          logs: logs.removed,
          tokenTransfers: tokenTransfers.removed,
          nativeTransfers: nativeTransfers.removed,
          transactions: transactions.removed,
          olderThanDays: this.retentionDays,
          txOlderThanDays: this.retentionDays * this.txRetentionMultiplier,
        });
      }
    } catch (err) {
      this.logger.warn("Explorer prune failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.pruning = false;
    }
  }

  /**
   * Drain one table in bounded chunks, yielding the event loop between
   * transactions so a backlog can never stall live ingest (SwapPruner pattern).
   * `complete` distinguishes "table drained to the cutoff" (short final chunk)
   * from "stop() cut the pass short" — only the former may advance the
   * coverage watermark.
   */
  private async drain(
    deleteChunk: (chunkSize: number) => Promise<number>,
  ): Promise<{ removed: number; complete: boolean }> {
    let removed = 0;
    for (;;) {
      if (!this.running) return { removed, complete: false };
      const n = await deleteChunk(this.batchRows);
      removed += n;
      if (n < this.batchRows) return { removed, complete: true };
      // Release the write lock and let the event loop run other work.
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
}
