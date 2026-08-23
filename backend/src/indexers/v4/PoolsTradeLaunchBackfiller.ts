import type {
  IBackfillTracker,
  IChainClient,
  ILifecycle,
  ILogDecoder,
  ILogger,
  IMetaRepository,
} from "../../interfaces";
import type { Log } from "../../types";
import { POOLS_TRADE_TOKEN_LAUNCHED_TOPIC } from "../../indexer/abis/poolsTradeLaunchpad";
import type { PoolsTradeLaunchIndexer } from "./PoolsTradeLaunchIndexer";

/** Checkpoint cursor (block height the walk has fully ingested through). */
const META_CURSOR = "poolsTradeLaunchBackfillBlock";
/** Factory-set identity — a config change restarts the walk from genesis. */
const META_FOR = "poolsTradeLaunchBackfillFor";
/** Blocks per getLogs request (address+topic filtered = cheap on the node). */
const CHUNK = 50_000;
const CHUNK_PAUSE_MS = 400;
const EVENT_PAUSE_MS = 10;

/**
 * One-shot, checkpointed walk over the pools.trade launchpads' TokenLaunched
 * history (V4InitializeBackfiller pattern). Launches announced before
 * enablement would otherwise never get rows — upsert is keyed on token, so
 * replays and overlap with the live tail are harmless.
 */
export class PoolsTradeLaunchBackfiller implements ILifecycle {
  private readonly logger: ILogger;
  private readonly factories: string[];
  private running = false;

  constructor(
    private readonly client: IChainClient,
    private readonly decoder: ILogDecoder,
    private readonly launchIndexer: PoolsTradeLaunchIndexer,
    private readonly meta: IMetaRepository,
    factories: readonly string[],
    logger: ILogger,
    private readonly tracker?: IBackfillTracker,
  ) {
    this.logger = logger.child("poolstrade-launch-backfill");
    this.factories = factories.map((f) => f.toLowerCase());
  }

  public async start(): Promise<void> {
    if (this.factories.length === 0) {
      this.tracker?.skip("poolstrade-launches", "No pools.trade launchpads configured");
      return;
    }
    this.running = true;
    void this.run();
  }

  public async stop(): Promise<void> {
    this.running = false;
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
            if (tsByBlock.size > 10_000) tsByBlock.clear();
          }
          await this.launchIndexer.handleEvent({ ...decoded, ts });
          launches++;
          if (EVENT_PAUSE_MS > 0) await new Promise<void>((r) => setTimeout(r, EVENT_PAUSE_MS));
        }
        cursor = chunkEnd + 1;
        await this.meta.set(META_CURSOR, String(cursor));
        this.tracker?.update("poolstrade-launches", {
          current: Math.min(cursor, head),
          total: head,
          detail: `${launches} launches · at block ${Math.min(cursor, head).toLocaleString()}`,
        });
        await new Promise<void>((r) => setTimeout(r, CHUNK_PAUSE_MS));
      }

      if (this.running) {
        await this.meta.set(META_FOR, this.backfillKey());
        this.tracker?.complete("poolstrade-launches", `${launches} launches ingested`);
        this.logger.info("pools.trade launch history walk complete", { launches });
      }
    } catch (err) {
      this.tracker?.fail(
        "poolstrade-launches",
        err instanceof Error ? err.message : String(err),
      );
      this.logger.error("pools.trade launch walk failed (resumes from checkpoint)", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async getLogsSplit(from: number, to: number): Promise<Log[]> {
    try {
      return await this.client.getLogs({
        fromBlock: from,
        toBlock: to,
        address: this.factories,
        topics: [POOLS_TRADE_TOKEN_LAUNCHED_TOPIC],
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
