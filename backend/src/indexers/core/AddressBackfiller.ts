import type { IChainClient, ILifecycle, ILogger } from "../../interfaces";
import type { IExplorerMeta } from "../../database/repositories/explorer";
import { BackgroundWork } from "../../lifecycle/BackgroundWork";
import { BlockscoutClient } from "../../services/BlockscoutClient";
import { mapWithConcurrency } from "../../utils/concurrency";
import { contiguousRuns, type CoreIndexer } from "./CoreIndexer";
import type { RelationshipAggregator } from "./RelationshipAggregator";

/** Meta queue of lowercase addresses waiting for on-demand backfill. */
export const META_ADDR_BACKFILL_QUEUE = "explorer:addr_backfill_queue";
/** Per-address JSON status under `explorer:addr_backfill:{address}`. */
export const META_ADDR_BACKFILL_PREFIX = "explorer:addr_backfill:";
/** Bounded ring of the most recent address-backfill jobs (newest first) for the ops dashboard. */
export const META_ADDR_BACKFILL_RECENT = "explorer:addr_backfill_recent";

/** How many recent jobs to retain for the dashboard. */
const RECENT_LIMIT = 10;

/** A single recent address-backfill job surfaced on the ops dashboard. */
export interface AddressBackfillRecentJob {
  address: string;
  status: AddressBackfillState;
  txsFound: number;
  blocksDone: number;
  blocksTotal: number;
  /** When this entry was last updated (unix ms). */
  at: number;
}

export type AddressBackfillState = "idle" | "pending" | "running" | "complete" | "failed" | "unavailable";

export interface AddressBackfillStatus {
  status: AddressBackfillState;
  txsFound: number;
  blocksTotal: number;
  blocksDone: number;
  error?: string;
  startedAt?: number;
  finishedAt?: number;
}

export interface AddressBackfillerConfig {
  readonly enabled: boolean;
  readonly explorerApiUrl: string | undefined;
  readonly explorerApiKey: string | undefined;
  /** Max Blockscout rows scanned to discover blocks. */
  readonly maxTxs: number;
  /** Max unique blocks ingested per address per run. */
  readonly maxBlocks: number;
  /** Parallel `ingestBlock` calls per address job. */
  readonly concurrency: number;
  /** Worker poll interval when the queue is idle (ms). */
  readonly pollIntervalMs: number;
}

const EMPTY_STATUS: AddressBackfillStatus = {
  status: "idle",
  txsFound: 0,
  blocksTotal: 0,
  blocksDone: 0,
};

/** A pending/running claim older than this belongs to a dead process. */
const STALE_CLAIM_MS = 60 * 60_000;

function statusKey(address: string): string {
  return `${META_ADDR_BACKFILL_PREFIX}${address.toLowerCase()}`;
}

function parseStatus(raw: string | undefined): AddressBackfillStatus {
  if (!raw) return { ...EMPTY_STATUS };
  try {
    const o = JSON.parse(raw) as AddressBackfillStatus;
    return {
      status: o.status ?? "idle",
      txsFound: o.txsFound ?? 0,
      blocksTotal: o.blocksTotal ?? 0,
      blocksDone: o.blocksDone ?? 0,
      error: o.error,
      startedAt: o.startedAt,
      finishedAt: o.finishedAt,
    };
  } catch {
    return { ...EMPTY_STATUS };
  }
}

/**
 * On-demand address history ingestion.
 *
 * When a user opens an address with no indexed activity, the API enqueues the
 * address here. This worker (explorer process) discovers historical blocks via
 * Blockscout, ingests them with {@link CoreIndexer.ingestBlock} (without moving
 * the live watermark), then runs {@link RelationshipAggregator.aggregateRange}
 * so graphs/counterparties light up immediately.
 *
 * Exactly-once aggregation: the relationship table is ADDITIVE, so a job may
 * only aggregate blocks nobody else has or will. That set is precisely the
 * blocks this job genuinely inserted (ingestBlock reported new — already-indexed
 * blocks were aggregated by whichever pass first inserted them) that sit at or
 * below the aggregator watermark read inside that block's own commit, which
 * takes turns with the sweep's passes (ingestBlock's onCoverage). The sweep
 * passed those blocks while they were absent and never re-visits; anything
 * above is the sweep's to pick up when it arrives, and it finds the block
 * committed. One read before ingestion would race the sweep: a pass that
 * advanced over a block while that block's RPC fetch was pending left it in
 * neither set. Those blocks are aggregated as exact contiguous runs, never as
 * one min..max span — the discovered list is sparse, and a span would
 * re-sweep every already-aggregated block in the holes.
 */
export class AddressBackfiller implements ILifecycle {
  private readonly logger: ILogger;
  private readonly blockscout: BlockscoutClient;
  private running = false;
  private working = false;
  /** The loop, for stop() to wait on. */
  private readonly background = new BackgroundWork();

  constructor(
    private readonly coreIndexer: CoreIndexer | undefined,
    private readonly relationships: RelationshipAggregator | undefined,
    private readonly meta: IExplorerMeta,
    private readonly client: IChainClient,
    private readonly config: AddressBackfillerConfig,
    logger: ILogger,
  ) {
    this.logger = logger.child("addr-backfill");
    this.blockscout = new BlockscoutClient(
      config.explorerApiUrl,
      config.explorerApiKey,
      this.logger,
    );
  }

  public async start(): Promise<void> {
    if (!this.config.enabled || !this.coreIndexer || !this.relationships) {
      return;
    }
    if (this.running) return;
    this.running = true;
    this.background.reset();
    void this.background.track(this.loop());
    this.logger.info("Address backfill worker started");
  }

  /**
   * Resolves once the job in flight has stopped: it takes no new blocks,
   * lets the ones in flight commit, aggregates those, and goes back on the
   * queue for the next boot.
   */
  public async stop(): Promise<void> {
    this.running = false;
    await this.background.settle();
  }

  public async getStatus(address: string): Promise<AddressBackfillStatus> {
    if (!this.config.enabled) return { ...EMPTY_STATUS, status: "unavailable" };
    return parseStatus(await this.meta.get(statusKey(address)));
  }

  /** Idempotent enqueue — safe to call on every address page view. */
  public async enqueue(address: string): Promise<AddressBackfillStatus> {
    if (!this.config.enabled) return { ...EMPTY_STATUS, status: "unavailable" };
    if (!this.blockscout.available) {
      return { ...EMPTY_STATUS, status: "unavailable", error: "Blockscout API not configured" };
    }

    const a = address.toLowerCase();
    const current = await this.getStatus(a);
    if (current.status === "pending" || current.status === "running") {
      // A process restart mid-job leaves the claim stamped forever (the
      // queue is not re-seeded from status rows), which would refuse this
      // address for good — the 0x1492… marker sat "running" for 18 days
      // (found 2026-08-26). Real jobs finish in minutes: an hour-old claim
      // belongs to a dead process and falls through to a fresh enqueue.
      const age = Date.now() - (current.startedAt ?? 0);
      if (age < STALE_CLAIM_MS) return current;
      this.logger.warn("Reclaiming stale address-backfill job", {
        address: a,
        status: current.status,
        ageMs: age,
      });
    }
    if (current.status === "complete" && current.blocksDone > 0) {
      return current;
    }

    const next: AddressBackfillStatus = {
      status: "pending",
      txsFound: 0,
      blocksTotal: 0,
      blocksDone: 0,
      startedAt: Date.now(),
    };
    await this.writeStatus(a, next);
    await this.pushQueue(a);
    return next;
  }

  private async loop(): Promise<void> {
    await this.sleep(1500);
    while (this.running) {
      if (!this.working) {
        try {
          const next = await this.popQueue();
          if (next) {
            this.working = true;
            await this.runOne(next);
            this.working = false;
            continue;
          }
        } catch (err) {
          this.working = false;
          this.background.logFailure(this.logger, "error", "Address backfill job failed", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      await this.sleep(this.config.pollIntervalMs);
    }
  }

  private async runOne(address: string): Promise<void> {
    const a = address.toLowerCase();
    this.logger.info("Starting address backfill", { address: a });

    await this.writeStatus(a, {
      status: "running",
      txsFound: 0,
      blocksTotal: 0,
      blocksDone: 0,
      startedAt: Date.now(),
    });

    try {
      const rows = await this.blockscout.discoverTransactionBlocks(a, this.config.maxTxs);
      if (!rows.length) {
        await this.writeStatus(a, {
          status: "complete",
          txsFound: 0,
          blocksTotal: 0,
          blocksDone: 0,
          finishedAt: Date.now(),
          error: "No transactions found in external index",
        });
        return;
      }

      const blockSet = new Set<number>();
      const unresolved: string[] = [];
      for (const row of rows) {
        if (row.blockNumber != null && Number.isFinite(row.blockNumber)) {
          blockSet.add(row.blockNumber);
        } else {
          unresolved.push(row.hash);
        }
      }

      if (unresolved.length && typeof this.client.getTransactionReceipt === "function") {
        const getReceipt = this.client.getTransactionReceipt.bind(this.client);
        await mapWithConcurrency(unresolved, Math.min(4, this.config.concurrency), async (hash) => {
          const receipt = await getReceipt(hash).catch(() => null);
          if (receipt?.blockNumber != null) blockSet.add(receipt.blockNumber);
        });
      }

      const blocks = [...blockSet].sort((x, y) => x - y).slice(0, this.config.maxBlocks);
      if (!blocks.length) {
        await this.writeStatus(a, {
          status: "failed",
          txsFound: rows.length,
          blocksTotal: 0,
          blocksDone: 0,
          error: "Could not resolve block numbers for discovered transactions",
          finishedAt: Date.now(),
        });
        return;
      }

      await this.writeStatus(a, {
        status: "running",
        txsFound: rows.length,
        blocksTotal: blocks.length,
        blocksDone: 0,
        startedAt: Date.now(),
      });

      // Capture each block's coverage boundary inside its source commit. A
      // job-wide pre-read races the forward sweep while RPC fetches are pending.
      const repairNovel: number[] = [];

      let done = 0;
      const novel: number[] = [];
      // A failed block must not cost the blocks that did commit: a block
      // committed as novel is never novel again, so the aggregation below is
      // the only thing that will ever count its edges. No worker throws, so
      // the job waits for every in-flight commit and aggregates them all
      // before it reports the first failure. It stops taking new blocks once
      // it has seen as many failures as it has workers: a lone bad block does
      // not keep the rest of the address out, and an RPC outage still ends
      // the job within a few blocks, as it did when each failure ended its
      // worker.
      const failures: Error[] = [];
      // Blocks not started because stop() began; the job is re-queued for them.
      let left = 0;
      await mapWithConcurrency(blocks, this.config.concurrency, async (blockNumber) => {
        if (failures.length >= this.config.concurrency) return;
        if (this.background.stopping) {
          left += 1;
          return;
        }
        try {
          let preRelWatermark = -1;
          if (await this.coreIndexer!.ingestBlock(blockNumber, (watermark) => { preRelWatermark = watermark; })) {
            novel.push(blockNumber);
            if (blockNumber <= preRelWatermark) repairNovel.push(blockNumber);
          }
          done += 1;
          if (done === blocks.length || done % 5 === 0) {
            await this.writeStatus(a, {
              status: "running",
              txsFound: rows.length,
              blocksTotal: blocks.length,
              blocksDone: done,
              startedAt: Date.now(),
            });
          }
        } catch (err) {
          failures.push(err instanceof Error ? err : new Error(String(err)));
          this.logger.warn("Address backfill block failed", {
            address: a,
            block: blockNumber,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });

      // Aggregate ONLY the genuinely-new blocks the sweep already passed, as
      // exact contiguous runs — see the class comment. Already-indexed blocks
      // and blocks ahead of the sweep must not feed the additive table again.
      // This runs when a block failed too: a failed block committed nothing,
      // so it is novel again on the re-run that counts it.
      // Accepted residual (adversarial review 2026-08-22): a crash between the
      // per-block ingest commits above and this loop, or an aggregateRange
      // call that fails, leaves those novel blocks' relationships unaggregated
      // — a bounded UNDERcount, chosen deliberately over any path that could
      // permanently inflate the additive table. The fire-and-forget
      // aggregation hook of the history walk and the heals shares the same
      // trade.
      const runs = contiguousRuns(
        repairNovel.sort((x, y) => x - y),
      );
      for (const [runFrom, runTo] of runs) {
        await this.relationships!.aggregateRange(runFrom, runTo);
      }
      if (failures.length) throw failures[0];
      if (left > 0) {
        // Stopped part-way. A committed block is not novel on the re-run, so
        // re-queuing counts every block's edges once: these above, the rest then.
        await this.writeStatus(a, {
          status: "pending",
          txsFound: rows.length,
          blocksTotal: blocks.length,
          blocksDone: done,
          startedAt: Date.now(),
        });
        await this.pushQueue(a);
        this.logger.info("Address backfill paused by shutdown; re-queued for the next boot", {
          address: a,
          blocksDone: done,
          blocksLeft: left,
        });
        return;
      }

      await this.writeStatus(a, {
        status: "complete",
        txsFound: rows.length,
        blocksTotal: blocks.length,
        blocksDone: blocks.length,
        finishedAt: Date.now(),
      });

      this.logger.info("Address backfill complete", {
        address: a,
        txsFound: rows.length,
        blocks: blocks.length,
        blockRange: `${blocks[0]}-${blocks[blocks.length - 1]}`,
        newBlocks: novel.length,
        aggregatedRuns: runs.length,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await this.writeStatus(a, {
        status: "failed",
        txsFound: 0,
        blocksTotal: 0,
        blocksDone: 0,
        error: message,
        finishedAt: Date.now(),
      });
      this.background.logFailure(this.logger, "error", "Address backfill failed", { address: a, error: message });
    }
  }

  private async writeStatus(address: string, status: AddressBackfillStatus): Promise<void> {
    await this.meta.set(statusKey(address), JSON.stringify(status));
    await this.recordRecent(address, status);
  }

  /** Upsert this address into the bounded recent-jobs ring (newest first). */
  private async recordRecent(address: string, status: AddressBackfillStatus): Promise<void> {
    const a = address.toLowerCase();
    const entry: AddressBackfillRecentJob = {
      address: a,
      status: status.status,
      txsFound: status.txsFound,
      blocksDone: status.blocksDone,
      blocksTotal: status.blocksTotal,
      at: Date.now(),
    };
    try {
      const raw = await this.meta.get(META_ADDR_BACKFILL_RECENT);
      let list: AddressBackfillRecentJob[] = [];
      if (raw) {
        const parsed = JSON.parse(raw) as AddressBackfillRecentJob[];
        if (Array.isArray(parsed)) list = parsed.filter((e) => e && e.address !== a);
      }
      list.unshift(entry);
      if (list.length > RECENT_LIMIT) list.length = RECENT_LIMIT;
      await this.meta.set(META_ADDR_BACKFILL_RECENT, JSON.stringify(list));
    } catch {
      // Recent ring is best-effort telemetry; never let it break a backfill.
    }
  }

  private async readQueue(): Promise<string[]> {
    const raw = await this.meta.get(META_ADDR_BACKFILL_QUEUE);
    if (!raw) return [];
    try {
      const list = JSON.parse(raw) as string[];
      return Array.isArray(list) ? list.map((a) => a.toLowerCase()) : [];
    } catch {
      return [];
    }
  }

  private async pushQueue(address: string): Promise<void> {
    const a = address.toLowerCase();
    const queue = await this.readQueue();
    if (!queue.includes(a)) {
      queue.push(a);
      await this.meta.set(META_ADDR_BACKFILL_QUEUE, JSON.stringify(queue));
    }
  }

  private async popQueue(): Promise<string | null> {
    const queue = await this.readQueue();
    if (!queue.length) return null;
    const next = queue.shift()!;
    await this.meta.set(META_ADDR_BACKFILL_QUEUE, JSON.stringify(queue));
    return next;
  }

  private sleep(ms: number): Promise<void> {
    return this.background.sleep(ms, { unref: true });
  }
}
