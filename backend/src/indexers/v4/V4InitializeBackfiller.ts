import type {
  IAbiRegistry,
  IBackfillTracker,
  IChainClient,
  ILifecycle,
  ILogDecoder,
  ILogger,
  IMetaRepository,
} from "../../interfaces";
import type { Log } from "../../types";
import type { V4PoolIndexer } from "./V4PoolIndexer";

/** Checkpoint cursor (block height the walk has fully ingested through). */
const META_CURSOR = "v4InitBackfillBlock";
/** Manager-set identity — a config change restarts the walk from genesis. */
const META_FOR = "v4InitBackfillFor";
/** Blocks per getLogs request (address+topic filtered = cheap on the node). */
const CHUNK = 50_000;
/** Pause between chunks — the DB writer is the box's scarce resource. */
const CHUNK_PAUSE_MS = 500;
/** Pause between pool inserts within a chunk (metadata ensure = eth_calls). */
const EVENT_PAUSE_MS = 20;

/**
 * One-shot, checkpointed walk over the PoolManager's `Initialize` history.
 *
 * The live tail only sees v4 pools created after enablement; every pool
 * initialized before that would leave its swaps permanently unattributable
 * (the v4 swap path resolves pools cache/DB-only — no lazy chain fallback
 * exists for a PoolId). This walks genesis→head once, feeding each
 * Initialize through the same V4PoolIndexer as the live path (idempotent:
 * first-persist notification only), then marks itself done. Resumes from
 * the chunk checkpoint after a restart.
 */
export class V4InitializeBackfiller implements ILifecycle {
  private readonly logger: ILogger;
  private readonly managers: string[];
  private readonly topic0: string | undefined;
  private running = false;

  constructor(
    private readonly client: IChainClient,
    private readonly decoder: ILogDecoder,
    private readonly poolIndexer: V4PoolIndexer,
    private readonly meta: IMetaRepository,
    registry: IAbiRegistry,
    managers: string[],
    logger: ILogger,
    private readonly tracker?: IBackfillTracker,
  ) {
    this.logger = logger.child("v4-init-backfill");
    this.managers = managers.map((m) => m.toLowerCase());
    this.topic0 = registry.topicsForEvents(["Initialize"])[0];
  }

  public async start(): Promise<void> {
    if (this.managers.length === 0) {
      this.tracker?.skip("v4-pools", "No v4 PoolManagers configured");
      return;
    }
    if (!this.topic0) {
      this.tracker?.skip("v4-pools", "Initialize ABI missing");
      this.logger.warn("Skipped — v4 ABI not registered");
      return;
    }
    this.running = true;
    void this.run();
  }

  public async stop(): Promise<void> {
    this.running = false;
  }

  private backfillKey(): string {
    return [...this.managers].sort().join(",");
  }

  private async run(): Promise<void> {
    try {
      const head = await this.client.getBlockNumber();

      // Config change (different manager set) restarts from genesis.
      const doneFor = await this.meta.get(META_FOR);
      if (doneFor === this.backfillKey()) {
        this.tracker?.markComplete("v4-pools");
        this.logger.info("Skipped — v4 Initialize history already walked");
        return;
      }
      const cursorRaw = await this.meta.get(META_CURSOR);
      let cursor = cursorRaw ? Number.parseInt(cursorRaw, 10) : 0;
      if (!Number.isFinite(cursor) || cursor < 0) cursor = 0;

      this.tracker?.start(
        "v4-pools",
        head - cursor,
        `Walking v4 Initialize history ${cursor.toLocaleString()}–${head.toLocaleString()}`,
      );
      this.logger.info("Walking v4 Initialize history", { from: cursor, head });

      let pools = 0;
      const tsByBlock = new Map<number, number>();
      while (cursor <= head && this.running) {
        const chunkEnd = Math.min(head, cursor + CHUNK - 1);
        const logs = await this.getLogsSplit(cursor, chunkEnd);
        logs.sort((a, b) => a.blockNumber - b.blockNumber || a.index - b.index);
        for (const log of logs) {
          if (!this.running) break;
          const decoded = this.decoder.decode(log);
          if (!decoded) continue;
          let ts = tsByBlock.get(log.blockNumber);
          if (ts === undefined) {
            ts = await this.client.getBlockTimestamp(log.blockNumber).catch(() => 0);
            tsByBlock.set(log.blockNumber, ts);
            // Bound the memo — a genesis walk touches many distinct blocks.
            if (tsByBlock.size > 10_000) tsByBlock.clear();
          }
          await this.poolIndexer.handleEvent({ ...decoded, ts });
          pools++;
          if (EVENT_PAUSE_MS > 0) {
            await new Promise<void>((r) => setTimeout(r, EVENT_PAUSE_MS));
          }
        }
        cursor = chunkEnd + 1;
        await this.meta.set(META_CURSOR, String(cursor));
        this.tracker?.update("v4-pools", {
          current: Math.min(cursor, head),
          total: head,
          detail: `${pools} pools · at block ${Math.min(cursor, head).toLocaleString()}`,
        });
        await new Promise<void>((r) => setTimeout(r, CHUNK_PAUSE_MS));
      }

      if (this.running) {
        await this.meta.set(META_FOR, this.backfillKey());
        this.tracker?.complete("v4-pools", `${pools} v4 pools ingested`);
        this.logger.info("v4 Initialize history walk complete", { pools });
      }
    } catch (err) {
      this.tracker?.fail("v4-pools", err instanceof Error ? err.message : String(err));
      this.logger.error("v4 Initialize walk failed (resumes from checkpoint on restart)", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** Address+topic-filtered getLogs with range-split on RPC rejections. */
  private async getLogsSplit(from: number, to: number): Promise<Log[]> {
    try {
      return await this.client.getLogs({
        fromBlock: from,
        toBlock: to,
        address: this.managers,
        topics: this.topic0 ? [this.topic0] : undefined,
      });
    } catch (err) {
      if (to > from) {
        const mid = Math.floor((from + to) / 2);
        return [
          ...(await this.getLogsSplit(from, mid)),
          ...(await this.getLogsSplit(mid + 1, to)),
        ];
      }
      this.logger.warn("getLogs failed for single block; skipping", {
        block: from,
        error: err instanceof Error ? err.message : String(err),
      });
      return [];
    }
  }
}
