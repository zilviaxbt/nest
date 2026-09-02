import type { IChainClient, ILifecycle, ILogger } from "../../interfaces";
import type { AddressRelationship } from "../../types";
import type { IExplorerRepositories } from "../../database/repositories/explorer";
import { META_EXPLORER_LAST_BLOCK } from "./CoreIndexer";

/** Highest block the relationship aggregator has processed (shared explorer meta). */
export const META_REL_BLOCK = "explorerRelBlock";

/** Pause aggregation above this explorer live lag; resume under RESUME_LAG_BLOCKS. */
const PAUSE_LAG_BLOCKS = 500;
const RESUME_LAG_BLOCKS = 150;

export interface RelationshipAggregatorConfig {
  readonly intervalMs: number;
  /** Block span aggregated per pass (bounded so a pass stays cheap). */
  readonly chunkBlocks: number;
}

/**
 * Builds directional counterparty aggregates (`address_relationships`) from the
 * normalized `transactions` + `token_transfers` tables.
 *
 * Forward-only by watermark: each block range is aggregated exactly once and the
 * deltas are accumulated, so opening a graph never scans an address's full history.
 * NOTE: applyDeltas is ADDITIVE — re-aggregating a range double-counts its edges.
 * Every caller must guarantee exactly-once coverage: the loop via this watermark,
 * the history walker and AddressBackfiller by aggregating only the exact blocks
 * they genuinely inserted. Rewinding `explorerRelBlock` is NOT a safe re-run; a
 * rebuild means clearing address_relationships first.
 *
 * The watermark sweep yields to the explorer's catch-up on the same sticky
 * hysteresis as ExplorerGapHealer (pause >PAUSE_LAG_BLOCKS behind head, resume
 * <=RESUME_LAG_BLOCKS). Deferring is free precisely BECAUSE of the watermark:
 * a gated pass simply does not advance `explorerRelBlock`, so the deferred
 * range stays queued and the next permitted pass resumes at exactly last+1 —
 * nothing is dropped, nothing is rewound. The gate covers runOnce() ONLY:
 * aggregateRange() must stay ungated — its callers (history walker,
 * AddressBackfiller) invoke it exactly once for blocks they just inserted,
 * and a skipped call there would be a permanent undercount.
 */
export class RelationshipAggregator implements ILifecycle {
  private readonly logger: ILogger;
  private running = false;
  private timer: NodeJS.Timeout | undefined;
  /** Sticky gate state — true while aggregation is permitted. */
  private active = true;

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
    void this.loop();
  }

  public async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private async loop(): Promise<void> {
    await this.sleep(2000);
    while (this.running) {
      try {
        await this.runOnce();
      } catch (err) {
        this.logger.error("Aggregation pass failed", {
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

  /** Aggregate the next block range (public for tests). Returns blocks processed. */
  public async runOnce(): Promise<number> {
    // Defer, never discard: return before ANY watermark read/write, so
    // META_REL_BLOCK is untouched and the deferred range is re-attempted from
    // last+1 on the next permitted pass (the watermark is the queue).
    if (!(await this.permitted())) return 0;
    const head = await this.repos.meta.getNumber(META_EXPLORER_LAST_BLOCK);
    if (head === undefined) return 0;
    const last = (await this.repos.meta.getNumber(META_REL_BLOCK)) ?? -1;
    let from = last + 1;
    if (from > head) return 0;

    // Skip empty block gaps. The `transactions` table is NOT contiguous: the core
    // indexer's cold-start window and its lag safety-valve leave permanent history
    // gaps, and everything below the earliest ingested block is empty too. Crawling
    // those gaps one chunk at a time would stall relationships (and bubble-map edges)
    // for days, so jump straight to the next block that actually has data.
    const nextData = await this.repos.relationships.nextDataBlock(from);
    if (nextData === null || nextData > head) return 0; // no ingested data ahead yet
    if (nextData > from) {
      this.logger.info("Skipping empty block gap in relationship aggregation", {
        from,
        resumeAt: nextData,
        skipped: nextData - from,
      });
      await this.repos.meta.setNumber(META_REL_BLOCK, nextData - 1);
      from = nextData;
    }

    const to = Math.min(head, from + this.config.chunkBlocks - 1);
    await this.aggregateRange(from, to);
    await this.repos.meta.setNumber(META_REL_BLOCK, to);
    return to - from + 1;
  }

  /** Aggregate a specific block range into relationship deltas. */
  public async aggregateRange(from: number, to: number): Promise<void> {
    const deltas = new Map<string, AddressRelationship>();
    const key = (src: string, dst: string) => `${src}|${dst}`;
    const ensure = (src: string, dst: string, firstTs: number, lastTs: number): AddressRelationship => {
      const k = key(src, dst);
      let d = deltas.get(k);
      if (!d) {
        d = {
          src,
          dst,
          firstTs,
          lastTs,
          txCount: 0,
          successCount: 0,
          failCount: 0,
          nativeValue: "0",
          tokenTransferCount: 0,
          contractCalls: 0,
        };
        deltas.set(k, d);
      } else {
        d.firstTs = Math.min(d.firstTs, firstTs);
        d.lastTs = Math.max(d.lastTs, lastTs);
      }
      return d;
    };

    for (const row of await this.repos.relationships.aggregateTxRange(from, to)) {
      if (!row.dst) continue;
      const d = ensure(row.src, row.dst, row.firstTs, row.lastTs);
      d.txCount += row.tx;
      d.successCount += row.success;
      d.failCount += row.fail;
      d.contractCalls += row.calls;
      d.nativeValue = (BigInt(d.nativeValue) + BigInt(Math.round(row.nativeVal ?? 0))).toString();
    }

    for (const row of await this.repos.relationships.aggregateTransferRange(from, to)) {
      if (!row.dst) continue;
      const d = ensure(row.src, row.dst, row.firstTs, row.lastTs);
      d.tokenTransferCount += row.tt;
    }

    await this.repos.relationships.applyDeltas([...deltas.values()]);
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.timer = setTimeout(resolve, ms);
    });
  }
}
