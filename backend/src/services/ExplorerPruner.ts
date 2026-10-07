import type {
  ComputedFloor,
  ExplorerHistoryTable,
  IExplorerRepositories,
  RetentionPolicy,
} from "../database/repositories/explorer";
import {
  EXPLORER_HISTORY_TABLES,
  isExplorerPruneEnabled,
  lengthenedTables,
  lowerForPolicy,
  mergePublish,
  META_BALANCES_COVERED_FROM,
  META_EXPLORER_PRUNE_ENABLED,
  retentionCutoff,
  retentionWindowSeconds,
  sameRecord,
  samePolicy,
} from "../database/repositories/explorer";
import { META_EXPLORER_LAST_BLOCK } from "../indexers/core/CoreIndexer";
import type { IChainClient, ILifecycle, ILogger } from "../interfaces";
import { BackgroundWork } from "../lifecycle/BackgroundWork";

// The operator's runtime switch lives beside the retention floors, because
// writers read it too (retentionFloors.ts); it is still this pruner's switch.
export { isExplorerPruneEnabled, META_EXPLORER_PRUNE_ENABLED };

/** Pause pruning above this live lag; resume under RESUME_LAG_BLOCKS (ExplorerGapHealer's numbers). */
const PAUSE_LAG_BLOCKS = 500;
const RESUME_LAG_BLOCKS = 150;

/**
 * Retention floors rise only while the wall clock is at most this far ahead
 * of the chain: the ts of the explorer's newest committed block (design §3.6
 * step 1). A clock jump, or a node that stopped producing blocks while the
 * clock ran on, would otherwise push every cutoff past rows still in
 * retention by chain time. A lowering is never held by it (lowerAt).
 */
export const RETENTION_CHAIN_TIME_SLACK_SEC = 3_600;

/**
 * Block-distance sanity on a computed floor: a retention window of S seconds
 * spans at least S × this many blocks (the chain runs near 10 per second), so
 * a floor closer than that to the explorer's head comes from a bad timestamp,
 * not from the cutoff, and is refused.
 */
const MIN_BLOCKS_PER_SECOND = 2;

/** Chain time: the newest committed block (the live watermark's, else the highest indexed) and its ts. */
interface ChainTime {
  block: number;
  ts: number;
}

async function readChainTime(explorer: IExplorerRepositories): Promise<ChainTime | null> {
  const last = await explorer.meta.getNumber(META_EXPLORER_LAST_BLOCK);
  const top = last ?? (await explorer.blocks.maxNumber());
  if (top === null || top === undefined) return null;
  const ts = await explorer.blocks.tsAtOrBelow(top);
  return ts === null ? null : { block: top, ts };
}

/** Why floors may not rise now, or null when the chain-time check passes. */
function chainTimeHold(chain: ChainTime | null, nowSec: number): string | null {
  if (!chain) return "no committed block to read chain time from";
  const ahead = nowSec - chain.ts;
  if (ahead > RETENTION_CHAIN_TIME_SLACK_SEC) {
    return `wall clock is ${ahead}s ahead of chain time (block ${chain.block}), more than ${RETENTION_CHAIN_TIME_SLACK_SEC}s`;
  }
  return null;
}

/**
 * The time a lowering (amendment A5) computes its new cutoffs at: the wall
 * clock, but no more than the chain-time slack past the newest committed
 * block. A lowering is never held, because it takes min(stored, computed) and
 * so can only lower: a node that stalled, or an explorer that was down, while
 * the clock ran on must not keep a longer window from reaching the writers
 * (heals inside it would store nothing, and nothing heals them again). Bounded
 * by chain time, such a lowering reaches further back than the wall clock's
 * (a superset inside the band A5 accepts, which the pruner's next raise past
 * the chain-time check trims), and a wall clock that is itself wrong cannot
 * make it lower less. Without a committed block it is the wall clock.
 */
function lowerAt(chain: ChainTime | null, nowSec: number): number {
  return chain ? Math.min(nowSec, chain.ts + RETENTION_CHAIN_TIME_SLACK_SEC) : nowSec;
}

/**
 * Each table's floor under `policy` at `nowSec`: its cutoff, and 1 + the
 * highest indexed block whose ts is below it (0 when retention is off or no
 * block is that old). One blocks seek per distinct cutoff.
 */
async function computeFloors(
  explorer: IExplorerRepositories,
  tables: readonly ExplorerHistoryTable[],
  policy: RetentionPolicy,
  nowSec: number,
): Promise<Partial<Record<ExplorerHistoryTable, ComputedFloor>>> {
  const byCutoff = new Map<number, number>();
  const out: Partial<Record<ExplorerHistoryTable, ComputedFloor>> = {};
  for (const t of tables) {
    const cutoff = retentionCutoff(policy, t, nowSec);
    let floor = byCutoff.get(cutoff);
    if (floor === undefined) {
      floor = cutoff === -Infinity ? 0 : ((await explorer.blocks.maxNumberBefore(cutoff)) ?? -1) + 1;
      byCutoff.set(cutoff, floor);
    }
    out[t] = { cutoff, floor };
  }
  return out;
}

/**
 * Explorer boot, before any component starts (amendment A5): when the
 * retention window of a table is now LONGER than the one its floor was
 * computed under, lower that floor to max(storage floor, min(stored floor,
 * the floor of the new cutoff)), and its cutoff likewise, so heals inside the
 * extended window are stored and shown again. A shorter window changes
 * nothing here; it rises at the pruner's next complete drain. Retention off
 * (days 0) lowers every floor to its storage floor. Lowering never deletes or
 * hides a row, so nothing gates or holds it: not the pruner's switch or lag
 * gate, and not the chain-time check (lowerAt bounds the clock it computes
 * at instead). Should this pass fail, the pruner's next publish lowers too
 * (retention on), or the next boot does (retention off: no pruner runs).
 * No-op on a store that keeps no floors (SQLite) or has none yet.
 */
export async function reconcileRetentionFloorsAtBoot(
  explorer: IExplorerRepositories,
  policy: RetentionPolicy,
  logger: ILogger,
  nowSec: number = Math.floor(Date.now() / 1000),
): Promise<"none" | "unchanged" | "lowered"> {
  const state = await explorer.retention.readState();
  if (!state?.record) return "none";
  const record = state.record;
  const longer = samePolicy(record.policy, policy) ? [] : lengthenedTables(record.policy, policy);
  if (longer.length === 0) return "unchanged";
  const at = lowerAt(await readChainTime(explorer), nowSec);
  const next = lowerForPolicy(record, policy, await computeFloors(explorer, longer, policy, at), state.storage);
  await explorer.retention.writeRecord(next);
  logger.info("Retention floors lowered for the longer retention window", {
    from: record.policy,
    to: policy,
    floors: Object.fromEntries(longer.map((t) => [t, { was: record.floors[t], now: next.floors[t] }])),
  });
  return "lowered";
}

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
 *
 * Retention floors (Explorer Plan A PR-2): after each table's drain completes
 * the pruner publishes that table's floor (publishFloors), the block below
 * which writers store no row and user-facing readers show none. It is still
 * the only owner of retention: floors rise exactly when, and only when, its
 * deletes finish, under the same gates (operator switch, lag gate, the first
 * pass five minutes after boot), plus a chain-time check, and while the
 * operator switch is off writers skip nothing, as nothing is deleted. On a
 * plain table the deletes keep doing the physical work, so readers see what
 * they always saw while re-walks of old blocks stop writing rows only to
 * delete them; on a partitioned table the floor alone keeps the edge where
 * these deletes left it. A longer window lowers floors, ungated
 * (reconcileRetentionFloorsAtBoot, amendment A5).
 */
export class ExplorerPruner implements ILifecycle {
  private readonly logger: ILogger;
  private running = false;
  private pruning = false;
  private timer: NodeJS.Timeout | undefined;
  private firstRun: NodeJS.Timeout | undefined;
  /** The pass in flight, for stop() to wait on. */
  private readonly background = new BackgroundWork();
  /** Sticky lag-gate state — true while pruning is permitted (GapHealer pattern). */
  private active = true;
  /** Last operator on/off state read from the shared flag (for change logging). */
  private operatorEnabled = true;
  private lastLoggedOperator: boolean | null = null;
  /** True while the chain-time check holds every floor; the error is logged on the change only. */
  private floorsHeld = false;
  /**
   * Whether floorsHeld comes from a pass that ran since the switch or the lag
   * gate last skipped one. A skipped pass reads no chain time, so a hold found
   * before it says nothing about now (floorStatus).
   */
  private holdCurrent = false;
  /** Tables whose floor the block-distance check refuses; logged on the change only. */
  private readonly floorsRefused = new Set<ExplorerHistoryTable>();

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
    this.background.reset();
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
      this.background.run(() => this.prune());
      this.timer = setInterval(() => this.background.run(() => this.prune()), this.intervalMs);
      this.timer.unref?.();
    }, 5 * 60_000);
    this.firstRun.unref?.();
  }

  /**
   * The floors' hold and refusals as of the last pass, for the partition
   * manager's status record (same process; design §7): whether the
   * chain-time check holds every raise, and which tables' floors the
   * block-distance check refuses. The hold counts only while no pass has been
   * skipped since it was found: after a node stall the explorer often trails
   * the recovered head past the lag gate, and a hold kept from the stall then
   * paged as though the clock ran ahead of the chain (reviews dorm-1, ops-2).
   */
  public floorStatus(): { held: boolean; refused: ExplorerHistoryTable[] } {
    return { held: this.floorsHeld && this.holdCurrent, refused: [...this.floorsRefused] };
  }

  /**
   * Resolves once the pass in flight has finished its chunk. The pass then
   * ends incomplete: no coverage watermark move, no floor publish.
   */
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
    await this.background.settle();
  }

  private async prune(): Promise<void> {
    if (!this.running || this.pruning) return;
    this.pruning = true;
    try {
      // Operator kill-switch first (one indexed meta read), then the live-lag
      // gate. A skipped pass costs two meta reads and one head lookup; the
      // interval simply retries next tick.
      if (!(await this.operatorAllowsRun()) || !(await this.permitted())) {
        this.holdCurrent = false;
        return;
      }
      const nowSec = Math.floor(Date.now() / 1000);
      // The same cutoffs the retention floors are published from, so a floor
      // always sits exactly where its table's deletes stopped. The multiplier
      // may be fractional (e.g. 1.5); the tx window is floored to whole seconds.
      const baseCutoff = retentionCutoff(this.policy, "logs", nowSec);
      const txCutoff = retentionCutoff(this.policy, "transactions", nowSec);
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
      if (this.running) {
        await this.publishFloors(nowSec, {
          logs: logs.complete,
          token_transfers: tokenTransfers.complete,
          native_transfers: nativeTransfers.complete,
          transactions: transactions.complete,
        });
      }
    } catch (err) {
      this.background.logFailure(this.logger, "warn", "Explorer prune failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.pruning = false;
    }
  }

  /** The policy floors are computed and recorded under (retentionFloors.ts). */
  private get policy(): RetentionPolicy {
    return { days: this.retentionDays, txMult: this.txRetentionMultiplier };
  }

  /**
   * Publish the retention floor of every table whose drain to its cutoff
   * completed in this pass (Explorer Plan A PR-2): 1 + the highest indexed
   * block below that cutoff, merged into `explorer:retention_floors` by the
   * policy rules in retentionFloors.ts (one meta row, written only when it
   * changes). Per table and only after that table's own drain, so a floor
   * never hides a row before today's deletes have removed it: a reader of a
   * plain table sees exactly what this pruner leaves, and a cut-short drain
   * leaves its table's floor where it was. Floors are what writers skip below
   * and what readers of a partitioned table cannot see past.
   *
   * Raises are held, with an error, when the wall clock runs more than an
   * hour ahead of chain time (the deletes themselves are today's and still
   * ran); a lowering for a longer window never is (lowerAt). A table whose
   * computed floor fails the block-distance check is left out, also with an
   * error. On a store that keeps no floors (SQLite) nothing is read or
   * written. A failure here never fails the pass: the next pass retries.
   */
  private async publishFloors(nowSec: number, complete: Record<ExplorerHistoryTable, boolean>): Promise<void> {
    const tables = EXPLORER_HISTORY_TABLES.filter((t) => complete[t]);
    if (tables.length === 0) return;
    try {
      const state = await this.explorer.retention.readState();
      if (state === null) return;
      const chain = await readChainTime(this.explorer);
      const policy = this.policy;
      let record = state.record;
      if (record && !samePolicy(record.policy, policy)) {
        // The boot reconciliation did not land: lower now, whatever the
        // chain-time check below says (it guards raises only).
        const longer = lengthenedTables(record.policy, policy);
        const at = lowerAt(chain, nowSec);
        record = lowerForPolicy(record, policy, await computeFloors(this.explorer, longer, policy, at), state.storage);
      }
      const held = chainTimeHold(chain, nowSec);
      this.holdCurrent = true;
      if (held || !chain) {
        if (!this.floorsHeld) {
          this.logger.error("Retention floors held: no floor rises until chain time catches up", { reason: held });
        }
        this.floorsHeld = true;
        if (record && !sameRecord(record, state.record)) await this.explorer.retention.writeRecord(record);
        return;
      }
      if (this.floorsHeld) this.logger.info("Retention floors moving again: chain time is within bounds");
      this.floorsHeld = false;
      const computed = await computeFloors(this.explorer, tables, policy, nowSec);
      const accepted: Partial<Record<ExplorerHistoryTable, ComputedFloor>> = {};
      for (const t of tables) {
        const c = computed[t]!;
        const highest = chain.block - Math.floor(retentionWindowSeconds(policy, t) * MIN_BLOCKS_PER_SECOND);
        if (c.floor > highest) {
          if (!this.floorsRefused.has(t)) {
            this.logger.error("Retention floor refused: too close to the head for its window", {
              table: t,
              floor: c.floor,
              cutoff: c.cutoff,
              head: chain.block,
              highestAccepted: highest,
            });
          }
          this.floorsRefused.add(t);
          continue;
        }
        if (this.floorsRefused.delete(t)) this.logger.info("Retention floor accepted again", { table: t, floor: c.floor });
        accepted[t] = c;
      }
      const next = mergePublish(record, policy, accepted, state.storage, nowSec);
      if (!sameRecord(next, state.record)) {
        await this.explorer.retention.writeRecord(next);
        this.logger.debug("Retention floors published", { floors: next.floors, cutoffs: next.cutoffs });
      }
    } catch (err) {
      this.logger.warn("Retention floors not published", {
        error: err instanceof Error ? err.message : String(err),
      });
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
