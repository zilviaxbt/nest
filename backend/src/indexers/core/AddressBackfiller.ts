import type { IChainClient, ILifecycle, ILogger } from "../../interfaces";
import type { IExplorerMeta } from "../../database/repositories/explorer";
import { BlockscoutClient } from "../../services/BlockscoutClient";
import { mapWithConcurrency } from "../../utils/concurrency";
import type { CoreIndexer } from "./CoreIndexer";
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
 */
export class AddressBackfiller implements ILifecycle {
  private readonly logger: ILogger;
  private readonly blockscout: BlockscoutClient;
  private running = false;
  private timer: NodeJS.Timeout | undefined;
  private working = false;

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
    void this.loop();
    this.logger.info("Address backfill worker started");
  }

  public async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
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
      return current;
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
          this.logger.error("Address backfill job failed", {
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

      let done = 0;
      await mapWithConcurrency(blocks, this.config.concurrency, async (blockNumber) => {
        await this.coreIndexer!.ingestBlock(blockNumber);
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
      });

      const min = blocks[0]!;
      const max = blocks[blocks.length - 1]!;
      await this.relationships!.aggregateRange(min, max);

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
        blockRange: `${min}-${max}`,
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
      this.logger.error("Address backfill failed", { address: a, error: message });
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
    return new Promise((resolve) => {
      this.timer = setTimeout(resolve, ms);
      if (typeof this.timer.unref === "function") this.timer.unref();
    });
  }
}
