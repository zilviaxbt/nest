import type {
  IBackfillTracker,
  IChainClient,
  ILifecycle,
  ILogDecoder,
  ILogger,
  IMetaRepository,
} from "../../interfaces";
import { POOLS_TRADE_TOKEN_LAUNCHED_TOPIC } from "../../indexer/abis/poolsTradeLaunchpad";
import { BackgroundWork } from "../../lifecycle/BackgroundWork";
import { SkippedBlocks, getLogsSplit, sleep } from "./initializeScan";
import type { PoolsTradeLaunchIndexer } from "./PoolsTradeLaunchIndexer";

/** Checkpoint cursor: every block below it has been fully walked. */
const META_CURSOR = "poolsTradeLaunchBackfillBlock";
/** Factory-set identity — a config change restarts the walk from genesis. */
const META_FOR = "poolsTradeLaunchBackfillFor";
/** Blocks per getLogs request (address+topic filtered = cheap on the node). */
const CHUNK = 50_000;
const CHUNK_PAUSE_MS = 400;
const EVENT_PAUSE_MS = 10;

export interface PoolsTradeLaunchBackfillerOptions {
  readonly chunkPauseMs?: number;
  readonly eventPauseMs?: number;
}

/**
 * One-shot, checkpointed walk over the pools.trade launchpads' TokenLaunched
 * history (V4InitializeBackfiller pattern). Launches announced before
 * enablement would otherwise never get rows — upsert is keyed on token, so
 * replays and overlap with the live tail are harmless. The cursor only covers
 * fully processed blocks (a stop mid-chunk persists the first unprocessed
 * log's block).
 */
export class PoolsTradeLaunchBackfiller implements ILifecycle {
  private readonly logger: ILogger;
  private readonly factories: string[];
  private readonly chunkPauseMs: number;
  private readonly eventPauseMs: number;
  private running = false;
  /** The walk, for stop() to wait on. */
  private readonly background = new BackgroundWork();

  constructor(
    private readonly client: IChainClient,
    private readonly decoder: ILogDecoder,
    private readonly launchIndexer: PoolsTradeLaunchIndexer,
    private readonly meta: IMetaRepository,
    factories: readonly string[],
    logger: ILogger,
    private readonly tracker?: IBackfillTracker,
    options: PoolsTradeLaunchBackfillerOptions = {},
  ) {
    this.logger = logger.child("poolstrade-launch-backfill");
    this.factories = factories.map((f) => f.toLowerCase());
    this.chunkPauseMs = options.chunkPauseMs ?? CHUNK_PAUSE_MS;
    this.eventPauseMs = options.eventPauseMs ?? EVENT_PAUSE_MS;
  }

  public async start(): Promise<void> {
    if (this.factories.length === 0) {
      this.tracker?.skip("poolstrade-launches", "No pools.trade launchpads configured");
      return;
    }
    this.running = true;
    this.background.reset();
    void this.background.track(this.run());
  }

  /** Resolves once the walk has stopped at its next log and saved its cursor. */
  public async stop(): Promise<void> {
    this.running = false;
    await this.background.settle();
  }

  private backfillKey(): string {
    return [...this.factories].sort().join(",");
  }

  private async run(): Promise<void> {
    try {
      const head = await this.client.getBlockNumber();
      if ((await this.meta.get(META_FOR)) === this.backfillKey()) {
        this.tracker?.markComplete("poolstrade-launches");
        this.logger.info("Skipped — pools.trade launch history already walked");
        return;
      }
      const cursorRaw = await this.meta.get(META_CURSOR);
      let cursor = cursorRaw ? Number.parseInt(cursorRaw, 10) : 0;
      if (!Number.isFinite(cursor) || cursor < 0) cursor = 0;

      this.tracker?.start(
        "poolstrade-launches",
        head - cursor,
        `Walking pools.trade launch history ${cursor.toLocaleString()}–${head.toLocaleString()}`,
      );

      let launches = 0;
      const skipped = new SkippedBlocks(this.logger);
      const tsByBlock = new Map<number, number>();
      while (cursor <= head && this.running) {
        const chunkEnd = Math.min(head, cursor + CHUNK - 1);
        const logs = await getLogsSplit(
          this.client,
          { address: this.factories, topics: [POOLS_TRADE_TOKEN_LAUNCHED_TOPIC] },
          cursor,
          chunkEnd,
          { mode: "skip", skipped },
        );
        logs.sort((a, b) => a.blockNumber - b.blockNumber || a.index - b.index);
        // Block of the first log a stop left unprocessed: the checkpoint may
        // move up to it, never past it.
        let stoppedAt: number | undefined;
        for (const log of logs) {
          if (!this.running) {
            stoppedAt = log.blockNumber;
            break;
          }
          const decoded = this.decoder.decode(log);
          if (!decoded) continue;
          let ts = tsByBlock.get(log.blockNumber);
          if (ts === undefined) {
            ts = await this.client.getBlockTimestamp(log.blockNumber).catch(() => 0);
            tsByBlock.set(log.blockNumber, ts);
            if (tsByBlock.size > 10_000) tsByBlock.clear();
          }
          await this.launchIndexer.handleEvent({ ...decoded, ts });
          launches++;
          if (this.eventPauseMs > 0) await sleep(this.eventPauseMs);
        }
        cursor = stoppedAt ?? chunkEnd + 1;
        await this.meta.set(META_CURSOR, String(cursor));
        this.tracker?.update("poolstrade-launches", {
          current: Math.min(cursor, head),
          total: head,
          detail: `${launches} launches · at block ${Math.min(cursor, head).toLocaleString()}`,
        });
        if (stoppedAt !== undefined) break;
        await sleep(this.chunkPauseMs);
      }

      if (this.running && cursor > head) {
        await this.meta.set(META_FOR, this.backfillKey());
        this.tracker?.complete("poolstrade-launches", `${launches} launches ingested`);
        this.logger.info("pools.trade launch history walk complete", {
          launches,
          skippedBlocks: skipped.count,
          skippedSample: skipped.sample,
        });
      }
    } catch (err) {
      this.tracker?.fail(
        "poolstrade-launches",
        err instanceof Error ? err.message : String(err),
      );
      this.background.logFailure(this.logger, "error", "pools.trade launch walk failed (resumes from checkpoint)", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
