import type { ILifecycle, ILogger } from "../../interfaces";
import type { AddressRelationship } from "../../types";
import type { IExplorerRepositories } from "../../database/repositories/explorer";
import { META_EXPLORER_LAST_BLOCK } from "./CoreIndexer";
import { META_REL_BLOCK, withRelationshipCoverage } from "./relationshipCoverage";

/** Highest block the relationship aggregator has processed (shared explorer meta). */
export { META_REL_BLOCK } from "./relationshipCoverage";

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
 * the history walker and AddressBackfiller by aggregating only novel blocks
 * at or below the pre-ingest relationship watermark. Newer blocks belong to
 * the forward pass, even when inserted by a history/repair path. Rewinding
 * `explorerRelBlock` is NOT a safe re-run; a rebuild means clearing
 * address_relationships first.
 */
export class RelationshipAggregator implements ILifecycle {
  private readonly logger: ILogger;
  private running = false;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly repos: IExplorerRepositories,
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

  /** Aggregate the next block range (public for tests). Returns blocks processed. */
  public async runOnce(): Promise<number> {
    // Serialize passes within the supported single explorer process. The delta
    // writes and cursor share one transaction: retries cannot reapply committed
    // edges after a cursor-write failure.
    return withRelationshipCoverage(this.repos, () => this.repos.transaction(async (tx) => {
      const head = await tx.meta.getNumber(META_EXPLORER_LAST_BLOCK);
      if (head === undefined) return 0;
      const last = (await tx.meta.getNumber(META_REL_BLOCK)) ?? -1;
      let from = last + 1;
      if (from > head) return 0;
      const nextData = await tx.relationships.nextDataBlock(from);
      if (nextData === null || nextData > head) return 0;
      if (nextData > from) {
        this.logger.info("Skipping empty block gap in relationship aggregation", {
          from, resumeAt: nextData, skipped: nextData - from,
        });
        from = nextData;
      }
      const to = Math.min(head, from + this.config.chunkBlocks - 1);
      await this.aggregateRange(from, to, tx);
      await tx.meta.setNumber(META_REL_BLOCK, to);
      return to - from + 1;
    }));
  }

  /** Aggregate a specific block range into relationship deltas. */
  public async aggregateRange(
    from: number, to: number, repos: IExplorerRepositories = this.repos,
  ): Promise<void> {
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

    for (const row of await repos.relationships.aggregateTxRange(from, to)) {
      if (!row.dst) continue;
      const d = ensure(row.src, row.dst, row.firstTs, row.lastTs);
      d.txCount += row.tx;
      d.successCount += row.success;
      d.failCount += row.fail;
      d.contractCalls += row.calls;
      d.nativeValue = (BigInt(d.nativeValue) + BigInt(Math.round(row.nativeVal ?? 0))).toString();
    }

    for (const row of await repos.relationships.aggregateTransferRange(from, to)) {
      if (!row.dst) continue;
      const d = ensure(row.src, row.dst, row.firstTs, row.lastTs);
      d.tokenTransferCount += row.tt;
    }

    await repos.relationships.applyDeltas([...deltas.values()]);
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.timer = setTimeout(resolve, ms);
    });
  }
}
