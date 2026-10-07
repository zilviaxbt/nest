import type { IExplorerRepositories } from "../database/repositories/explorer";
import { META_BALANCES_COVERED_FROM } from "../database/repositories/explorer";
import { META_EXPLORER_LAST_BLOCK } from "../indexers/core/CoreIndexer";
import type { IChainClient, ILifecycle, ILogger } from "../interfaces";

/**
 * Explorer-meta key holding the runtime on/off switch for the pruner, so an
 * operator (monitor process) can pause/resume pruning (explorer process)
 * without an env edit + restart — the ReceiptEnricher kill-switch pattern.
 * Absent = on: retention stays governed by EXPLORER_RETENTION_DAYS alone until
 * the flag is first written. The value persists across restarts, so an
 * operator-off stays off until toggled back on.
 */
export const META_EXPLORER_PRUNE_ENABLED = "explorer:prune_enabled";

/** Interpret the runtime flag value; unset/blank means enabled (default on). */
export function isExplorerPruneEnabled(raw: string | undefined): boolean {
  if (raw == null || raw.trim() === "") return true;
  return !["0", "false", "off", "no"].includes(raw.trim().toLowerCase());
}

/** Pause pruning above this live lag; resume under RESUME_LAG_BLOCKS (ExplorerGapHealer's numbers). */
const PAUSE_LAG_BLOCKS = 500;
const RESUME_LAG_BLOCKS = 150;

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
 * BALANCE CAVEAT: token_balances are maintained INCREMENTALLY: each block's
 * ERC-20 deltas are applied once, in the transaction that first inserts its
 * `blocks` row (block novelty, Explorer Plan A PR-0) — and blocks are never
 * pruned, so pruning transfer HISTORY can neither skip nor repeat a delta.
 * Any full re-seed (backfillBalances recomputes from the surviving transfer
 * rows) would silently shrink every balance, which is why Application refuses
 * it on a pruned Postgres store. After a pass fully drains logs +
 * token_transfers, the pruner still records the cutoff as
 * `balances:covered_from`: NftBackfiller stops deriving below it (the logs are
 * gone), and the one-time delta floor seed reads it. Until PR-0 the delta path
 * itself skipped balance writes below it, because a pruned transfer row
 * re-ingested looked new to the old PK-novelty gate.
 *
 * SwapPruner pattern: rolling interval, chunked deletes that yield the event
 * loop between bounded transactions, staggered first run, unref'd timers,
 * `stop()` flips the running flag mid-drain. The FIRST enable against a grown
 * deployment drains months of backlog this way — expect it to run for hours in
 * `pruneBatchRows` chunks; that is the designed behavior, not a hang.
 *
 * Politeness (2026-08-31 audit): these deletes fight the explorer's catch-up
 * for the same saturated disk, so every pass — and every chunk inside a drain —
 * consults the same sticky live-lag gate ExplorerGapHealer uses (pause >500
 * blocks behind `explorerLastBlock`, resume <=150) plus the runtime operator
 * kill-switch above. A pass cut short by either gate reports `complete: false`,
 * so the balance-coverage watermark never advances on a partial drain.
 *
 * Both table shapes (Explorer Plan A): on Postgres every chunk reads its
 * table's relkind first and deletes with `DELETE FROM ONLY` from a plain
 * table only. Once a table is range-partitioned, its retention is the
 * retirement of whole partitions, so its chunks delete nothing and return 0
 * and the drain counts it as drained, coverage watermark included. ONLY keeps
 * a chunk that races the swap off every partition (a ctid is unique only
 * within one relation).
 */
export class ExplorerPruner implements ILifecycle {
  private readonly logger: ILogger;
  private running = false;
  private pruning = false;
  private timer: NodeJS.Timeout | undefined;
  private firstRun: NodeJS.Timeout | undefined;
  /** Sticky lag-gate state — true while pruning is permitted (GapHealer pattern). */
  private active = true;
  /** Last operator on/off state read from the shared flag (for change logging). */
  private operatorEnabled = true;
  private lastLoggedOperator: boolean | null = null;

  constructor(
    private readonly explorer: IExplorerRepositories,
    /** Head source for the live-lag gate — the live tail always wins. */
    private readonly client: IChainClient,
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
      // Operator kill-switch first (one indexed meta read), then the live-lag
      // gate. A skipped pass costs two meta reads and one head lookup; the
      // interval simply retries next tick.
      if (!(await this.operatorAllowsRun()) || !(await this.permitted())) return;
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
      // Both tables fully drained to the cutoff (not cut short by stop()):
      // advance the coverage watermark NftBackfiller bounds its walk on (and
      // the one-time delta floor seed reads). Monotonic max — a pass never
      // moves coverage backwards.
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
   * Runtime operator switch read from the shared explorer-meta flag
   * (ReceiptEnricher pattern). On a transient read error it keeps the last
   * known state so a DB blip never silently flips the switch. Logs on change.
   */
  private async operatorAllowsRun(): Promise<boolean> {
    try {
      const raw = await this.explorer.meta.get(META_EXPLORER_PRUNE_ENABLED);
      this.operatorEnabled = isExplorerPruneEnabled(raw);
    } catch {
      return this.operatorEnabled; // transient — hold current stance
    }
    if (this.operatorEnabled !== this.lastLoggedOperator) {
      this.lastLoggedOperator = this.operatorEnabled;
      this.logger.info(
        this.operatorEnabled
          ? "Explorer pruning enabled by operator"
          : "Explorer pruning paused by operator (meta flag)",
      );
    }
    return this.operatorEnabled;
  }

  /** Sticky lag gate: the live tail always wins (ExplorerGapHealer's mechanism). */
  private async permitted(): Promise<boolean> {
    try {
      const last = await this.explorer.meta.getNumber(META_EXPLORER_LAST_BLOCK);
      // No watermark = no live tail in this deployment (core indexer off, or a
      // brand-new store) — there is nothing to yield to, so retention may run.
      // Deliberate divergence from GapHealer, which fails closed here: healing
      // without a watermark is meaningless, pruning is not.
      if (last === undefined) return true;
      const head = await this.client.getBlockNumber();
      const lag = head - last;
      if (this.active && lag > PAUSE_LAG_BLOCKS) {
        this.active = false;
        this.logger.info("Pruning paused — yielding to the live tail", { lag });
      } else if (!this.active && lag <= RESUME_LAG_BLOCKS) {
        this.active = true;
        this.logger.info("Pruning resumed — live lag within budget", { lag });
      }
      return this.active;
    } catch {
      // Cannot see the lag — fail closed; retention can always wait a tick.
      return false;
    }
  }

  /**
   * Drain one table in bounded chunks, yielding the event loop between
   * transactions so a backlog can never stall live ingest (SwapPruner pattern).
   * `complete` distinguishes "table drained to the cutoff" (short final chunk)
   * from "stop() or a gate cut the pass short" — only the former may advance
   * the coverage watermark.
   */
  private async drain(
    deleteChunk: (chunkSize: number) => Promise<number>,
  ): Promise<{ removed: number; complete: boolean }> {
    let removed = 0;
    for (;;) {
      if (!this.running) return { removed, complete: false };
      // Re-checked between chunks: the FIRST-enable drain runs for hours, and
      // both gates must be able to stop it mid-backlog. Incomplete keeps the
      // coverage watermark honest, exactly like a stop() cut.
      if (!(await this.operatorAllowsRun()) || !(await this.permitted())) {
        return { removed, complete: false };
      }
      const n = await deleteChunk(this.batchRows);
      removed += n;
      if (n < this.batchRows) return { removed, complete: true };
      // Release the write lock and let the event loop run other work.
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
}
