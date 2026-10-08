import type { IChainClient, ILifecycle, ILogger } from "../../interfaces";
import type { IExplorerRepositories } from "../../database/repositories/explorer";
import { BackgroundWork } from "../../lifecycle/BackgroundWork";
import { META_EXPLORER_LAST_BLOCK } from "./CoreIndexer";
import { RelationshipDeltaAccumulator } from "./relationshipDeltas";
import { META_REL_BLOCK, withRelationshipCoverage } from "./relationshipCoverage";

/** Highest block the relationship aggregator has processed (shared explorer meta). */
export { META_REL_BLOCK } from "./relationshipCoverage";

/** Pause aggregation above this explorer live lag; resume under RESUME_LAG_BLOCKS. */
const PAUSE_LAG_BLOCKS = 500;
const RESUME_LAG_BLOCKS = 150;

/**
 * Most blocks one pass covers, whatever EXPLORER_REL_CHUNK_BLOCKS says (the
 * box runs 5000). A pass is one transaction, so the ACCESS SHARE locks its
 * reads take on transactions and token_transfers (and, once Explorer Plan A
 * partitions them, on the leaves its range touches) last until it commits,
 * a few seconds at this size. ACCESS SHARE conflicts only with ACCESS
 * EXCLUSIVE, but a waiting ACCESS EXCLUSIVE request (the partition manager's
 * stale-CHECK drop, a cutover step) queues every later reader and writer of
 * the table behind it until its lock_timeout, so a pass must stay short.
 */
export const MAX_PASS_BLOCKS = 500;

export interface RelationshipAggregatorConfig {
  readonly intervalMs: number;
  /**
   * Blocks one loop tick aggregates (EXPLORER_REL_CHUNK_BLOCKS), as
   * consecutive passes of at most MAX_PASS_BLOCKS each.
   */
  readonly chunkBlocks: number;
}

/**
 * Builds directional counterparty aggregates (`address_relationships`) from the
 * normalized `transactions` + `token_transfers` tables.
 *
 * Forward-only by watermark: each block range is aggregated exactly once and the
 * deltas are accumulated, so opening a graph never scans an address's full history.
 * NOTE: applyDeltas is ADDITIVE — re-aggregating a range double-counts its edges.
 * Exactly-once coverage, and who owns which block:
 *  - A pass (runOnce) is one transaction: its reads, its deltas and the
 *    `explorerRelBlock` watermark commit together or not at all, so a pass
 *    that fails anywhere is retried from the same watermark with nothing
 *    applied twice.
 *  - Every source commit that can land at or below the explorer tail a pass
 *    reads (the history walk and the gap heals through
 *    CoreIndexer.commitWindow, AddressBackfiller through ingestBlock) takes
 *    turns with the passes through the in-process coverage lock
 *    (relationshipCoverage.ts) and reads the watermark inside its own
 *    transaction. A pass therefore sees a source commit whole or not at all,
 *    and never jumps over one while skipping an empty gap.
 *  - The caller of a source commit aggregates only the novel blocks at or
 *    below the watermark that commit read: the sweep passed them while they
 *    were absent and never returns. Newer blocks are the sweep's, even when
 *    a history or repair path inserted them.
 *  - The live tail takes no lock and reads nothing: it only adds blocks above
 *    the explorer tail a pass read, which no pass aggregates or skips, so it
 *    never waits behind a pass or a heal.
 * The lock is in-process: this holds for the one explorer process the role
 * split runs, and a second writer of these tables would need a database lock
 * instead. Rewinding `explorerRelBlock` is NOT a safe re-run; a rebuild means
 * clearing address_relationships first.
 *
 * A loop tick covers up to `chunkBlocks` blocks as consecutive passes of at
 * most MAX_PASS_BLOCKS, each with its own transaction, gate check and turn at
 * the coverage lock: a waiting heal or backfill commit gets in between
 * passes, a tail that falls behind stops the tick at the next pass, and no
 * pass holds its table locks for long.
 *
 * The watermark sweep yields to the explorer's catch-up on the same sticky
 * hysteresis as ExplorerGapHealer (pause >PAUSE_LAG_BLOCKS behind head, resume
 * <=RESUME_LAG_BLOCKS). Deferring is free precisely BECAUSE of the watermark:
 * a gated pass simply does not advance `explorerRelBlock`, so the deferred
 * range stays queued and the next permitted pass resumes at exactly last+1 —
 * nothing is dropped, nothing is rewound. The gate covers the sweep's passes
 * (runOnce, and so every pass of runTick) ONLY:
 * aggregateRange() must stay ungated — its callers (the history walk's and
 * the heals' hook, AddressBackfiller) invoke it exactly once for blocks they
 * just inserted, and a skipped call there would be a permanent undercount.
 */
export class RelationshipAggregator implements ILifecycle {
  private readonly logger: ILogger;
  private running = false;
  /** Sticky gate state — true while aggregation is permitted. */
  private active = true;
  /** Set by stop(): runTick checks this, not `running`, so runTick() stays drivable on its own. */
  private stopped = false;
  /** The loop, for stop() to wait on. */
  private readonly background = new BackgroundWork();

  constructor(
    private readonly repos: IExplorerRepositories,
    private readonly client: IChainClient,
    private readonly config: RelationshipAggregatorConfig,
    logger: ILogger,
  ) {
    this.logger = logger.child("rel-aggregator");
  }

  public async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.stopped = false;
    this.background.reset();
    void this.background.track(this.loop());
  }

  /** Resolves once the pass in flight has committed (or rolled back); the tick ends there. */
  public async stop(): Promise<void> {
    this.running = false;
    this.stopped = true;
    await this.background.settle();
  }

  private async loop(): Promise<void> {
    await this.sleep(2000);
    while (this.running) {
      try {
        await this.runTick();
      } catch (err) {
        this.background.logFailure(this.logger, "error", "Aggregation pass failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      await this.sleep(this.config.intervalMs);
    }
  }

  /** Sticky lag gate, mirroring ExplorerGapHealer: the live tail always wins. */
  private async permitted(): Promise<boolean> {
    try {
      const last = await this.repos.meta.getNumber(META_EXPLORER_LAST_BLOCK);
      if (last === undefined) return false;
      const head = await this.client.getBlockNumber();
      const lag = head - last;
      if (this.active && lag > PAUSE_LAG_BLOCKS) {
        this.active = false;
        this.logger.info("Aggregation paused — yielding to the live tail", { lag });
      } else if (!this.active && lag <= RESUME_LAG_BLOCKS) {
        this.active = true;
        this.logger.info("Aggregation resumed — live lag within budget", { lag });
      }
      return this.active;
    } catch {
      return false;
    }
  }

  /**
   * One loop tick: consecutive passes until `chunkBlocks` blocks are covered,
   * a pass comes back short (it reached the explorer tail, was gated, or
   * found no data ahead) or stop() is called. Public for tests. Returns
   * blocks processed.
   */
  public async runTick(): Promise<number> {
    let processed = 0;
    while (!this.stopped && processed < this.config.chunkBlocks) {
      const span = Math.min(this.config.chunkBlocks - processed, MAX_PASS_BLOCKS);
      const n = await this.runOnce(span);
      processed += n;
      if (n < span) break;
    }
    return processed;
  }

  /**
   * Aggregate the next block range in one pass: at most `maxBlocks`, and
   * never more than MAX_PASS_BLOCKS (public for tests). Returns blocks
   * processed.
   */
  public async runOnce(maxBlocks: number = this.config.chunkBlocks): Promise<number> {
    // Defer, never discard: return before ANY watermark read/write, so
    // META_REL_BLOCK is untouched and the deferred range is re-attempted from
    // last+1 on the next permitted pass (the watermark is the queue).
    if (!(await this.permitted())) return 0;
    const span = Math.max(1, Math.min(maxBlocks, MAX_PASS_BLOCKS));
    // Serialize passes within the supported single explorer process. The delta
    // writes and cursor share one transaction: retries cannot reapply committed
    // edges after a cursor-write failure.
    return withRelationshipCoverage(this.repos, () => this.repos.transaction(async (tx) => {
      const head = await tx.meta.getNumber(META_EXPLORER_LAST_BLOCK);
      if (head === undefined) return 0;
      const last = (await tx.meta.getNumber(META_REL_BLOCK)) ?? -1;
      let from = last + 1;
      if (from > head) return 0;
      // Skip empty block gaps. The `transactions` table is NOT contiguous: the
      // core indexer's cold-start window and its lag safety-valve leave
      // permanent history gaps, and everything below the earliest ingested
      // block is empty too. Crawling those gaps one chunk at a time would
      // stall relationships (and bubble-map edges) for days, so jump straight
      // to the next block that actually has data. The skip rides this pass's
      // watermark write, and no source commit can land inside the gap while
      // the pass holds the coverage lock.
      const nextData = await tx.relationships.nextDataBlock(from);
      if (nextData === null || nextData > head) return 0;
      if (nextData > from) {
        this.logger.info("Skipping empty block gap in relationship aggregation", {
          from, resumeAt: nextData, skipped: nextData - from,
        });
        from = nextData;
      }
      const to = Math.min(head, from + span - 1);
      await this.aggregateRange(from, to, tx);
      await tx.meta.setNumber(META_REL_BLOCK, to);
      return to - from + 1;
    }));
  }

  /**
   * Aggregate a specific block range into relationship deltas. It reads
   * stored rows only, so a row CoreIndexer did not store because it is past
   * retention is never counted here: its edges were applied inline, in the
   * transaction that inserted its block (relationshipDeltas.ts, Explorer Plan
   * A PR-2). A row is either stored or not, so each is counted once.
   */
  public async aggregateRange(
    from: number, to: number, repos: IExplorerRepositories = this.repos,
  ): Promise<void> {
    const deltas = new RelationshipDeltaAccumulator();
    deltas.addTxAggs(await repos.relationships.aggregateTxRange(from, to));
    deltas.addTransferAggs(await repos.relationships.aggregateTransferRange(from, to));
    await repos.relationships.applyDeltas(deltas.toArray());
  }

  private sleep(ms: number): Promise<void> {
    return this.background.sleep(ms);
  }
}
