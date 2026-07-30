import type {
  IAbiRegistry,
  IChainClient,
  IEventDispatcher,
  ILifecycle,
  ILogDecoder,
  ILogger,
  IMetaRepository,
  IMetrics,
} from "../interfaces";
import { PairService } from "../services/PairService";
import type { AppConfig, DecodedEvent, Log } from "../types";
import { mapWithConcurrency } from "../utils/concurrency";
import {
  META_DEX_BACKFILL_FLOOR,
  META_DEX_LAST_BLOCK,
  waitWhileDexLiveLagHigh,
} from "./dexLivePriority";

const META_LAST_BLOCK = META_DEX_LAST_BLOCK;
const META_BACKFILL_FLOOR = META_DEX_BACKFILL_FLOOR;

/** Blocks the live tail covers on a cold start / skip-ahead (history fills gaps). */
const LIVE_WARMUP_BLOCKS = 800;
/**
 * If the live cursor is farther behind than this, skip ahead to head - warmup.
 * Checked continuously (not only at boot) so a dense getLogs window can't bury
 * the tail while the chain keeps producing ~10 blk/s.
 */
const MAX_LIVE_CATCHUP_BLOCKS = 1_500;
/** Live getLogs windows — keep small so the watermark advances every few seconds. */
const LIVE_LOG_CHUNK_BLOCKS = 100;

interface ProcessRangeOptions {
  backfill?: boolean;
}

/**
 * The ingestion engine for HTTP RPCs.
 *
 * Instead of fetching every transaction of every block, it pulls ONLY the logs we
 * care about (Swap/Sync/Mint/Burn/PairCreated) via `eth_getLogs`, in bounded
 * block-range chunks.
 *
 * On a fast chain (sub-second blocks) a full-day backfill is millions of swaps and
 * thousands of pool discoveries, so ingestion runs as TWO concurrent loops:
 *
 *  - **Live tail** — forwards from the head, so brand-new trades appear instantly.
 *    Progress is persisted (`lastProcessedBlock`) and resumes on restart.
 *  - **History backfill** — walks BACKWARD from the head across the configured
 *    window. Recent-first means the currently-active pools (and thus accurate 24h
 *    volume) fill within minutes and converge as it reaches older blocks. Its
 *    floor progress is persisted so restarts resume instead of re-scanning.
 *
 * Backfill batches pre-resolve unknown pairs in parallel, then dispatch events
 * concurrently. Failed pair RPC lookups are cached so they are not retried.
 */
export class LogPoller implements ILifecycle {
  private readonly logger: ILogger;
  private readonly topics: string[];
  private running = false;
  private timer: NodeJS.Timeout | undefined;
  /** Deferred-start timer used when the initial chain-head fetch is rate-limited. */
  private startTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly client: IChainClient,
    private readonly decoder: ILogDecoder,
    private readonly dispatcher: IEventDispatcher,
    private readonly pairService: PairService,
    private readonly meta: IMetaRepository,
    registry: IAbiRegistry,
    private readonly config: AppConfig,
    /** Event names to track (their topic0 hashes form the getLogs filter). */
    trackedEvents: readonly string[],
    private readonly metrics: IMetrics | undefined,
    logger: ILogger,
  ) {
    this.logger = logger.child("poller");
    this.topics = registry.topicsForEvents(trackedEvents);
    if (this.topics.length === 0) {
      this.logger.warn("No topics resolved for tracked events", { trackedEvents });
    }
  }

  public async start(): Promise<void> {
    if (this.running) return;
    this.running = true;

    if (process.env.INDEXER_PAUSED === "1" || process.env.INDEXER_PAUSED === "true") {
      this.logger.warn("Indexer paused via INDEXER_PAUSED — API-only mode");
      return;
    }

    await this.beginIngestion();
  }

  /**
   * Fetch the chain head and launch the live + backfill loops. The initial head
   * fetch is the first RPC call after startup, so a transient rate-limit (HTTP
   * 429) here must NOT be fatal — otherwise the whole process (including the
   * already-listening monitoring dashboard) would exit. On failure we back off
   * and retry in the background, leaving the API/dashboard up; ingestion simply
   * begins a little later once the RPC recovers.
   */
  private async beginIngestion(attempt = 1): Promise<void> {
    if (!this.running) return;

    let head: number;
    try {
      head = await this.client.getBlockNumber();
    } catch (err) {
      const delayMs = Math.min(60_000, 5_000 * attempt);
      this.logger.warn("Chain head unavailable on startup (RPC rate-limited?); deferring ingestion", {
        attempt,
        retryInMs: delayMs,
        error: err instanceof Error ? err.message : String(err),
      });
      this.startTimer = setTimeout(() => {
        void this.beginIngestion(attempt + 1);
      }, delayMs);
      return;
    }

    const resumeFrom = this.meta.getNumber(META_LAST_BLOCK);
    let liveStart =
      resumeFrom !== undefined ? resumeFrom + 1 : Math.max(0, head - LIVE_WARMUP_BLOCKS);

    if (head - liveStart > MAX_LIVE_CATCHUP_BLOCKS) {
      const skippedTo = Math.max(0, head - LIVE_WARMUP_BLOCKS);
      this.logger.warn("Live cursor too far behind — skipping ahead so API stays responsive", {
        head,
        resumeFrom: liveStart,
        lagBlocks: head - liveStart,
        skippedTo,
      });
      liveStart = skippedTo;
      this.meta.setNumber(META_LAST_BLOCK, Math.max(0, liveStart - 1));
    }

    this.logger.info("Starting ingestion", {
      head,
      liveStart,
      mode: resumeFrom !== undefined ? "resume" : "cold-start",
      backfillBlocks: this.config.indexer.backfillBlocks,
      backfillDispatchConcurrency: this.config.indexer.backfillDispatchConcurrency,
    });

    void this.liveLoop(liveStart);
    void this.backfillLoop(head);
  }

  public async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.startTimer) {
      clearTimeout(this.startTimer);
      this.startTimer = undefined;
    }
    this.logger.info("Stopped");
  }

  /** Live tail: process forward from `cursor`, then poll for new blocks. */
  private async liveLoop(startBlock: number): Promise<void> {
    // Brief delay so Express can bind and serve before catch-up work begins.
    await this.sleep(750);
    let cursor = startBlock;

    while (this.running) {
      try {
        const head = await this.client.getBlockNumber();
        const target = head - this.config.indexer.confirmations;

        // Skip ahead if a slow/dense window let lag blow out mid-run.
        if (cursor <= target && target - cursor > MAX_LIVE_CATCHUP_BLOCKS) {
          const skippedTo = Math.max(cursor, target - LIVE_WARMUP_BLOCKS + 1);
          this.logger.warn("Live cursor too far behind — skipping ahead so API stays responsive", {
            head,
            resumeFrom: cursor,
            lagBlocks: target - cursor + this.config.indexer.confirmations,
            skippedTo,
          });
          cursor = skippedTo;
          this.meta.setNumber(META_LAST_BLOCK, Math.max(0, cursor - 1));
        }

        if (cursor > target) {
          await this.sleep(this.config.indexer.pollIntervalMs);
          continue;
        }

        // Small windows: a 1000-block getLogs on this chain can return so many
        // Swap/Sync logs that dispatch+pair RPC stalls for minutes while head runs away.
        const liveChunk = Math.min(this.config.indexer.logChunkSize, LIVE_LOG_CHUNK_BLOCKS);
        const to = Math.min(target, cursor + liveChunk - 1);
        this.logger.debug("Live window", { from: cursor, to, lag: target - cursor });
        await this.processRange(cursor, to, { backfill: false });
        this.meta.setNumber(META_LAST_BLOCK, to);
        cursor = to + 1;
        if ((to & 0x3ff) < liveChunk) {
          this.logger.info("Live catch-up", { at: to, behind: Math.max(0, target - to) });
        }
        await new Promise<void>((r) => setImmediate(r));
      } catch (err) {
        this.logger.error("Live poll cycle failed; backing off", {
          error: err instanceof Error ? err.message : String(err),
        });
        await this.sleep(this.config.indexer.pollIntervalMs);
      }
    }
  }

  /**
   * History backfill: walk backward from the head across the configured window so
   * recent (high-value) activity is indexed first. One-shot; floor progress is
   * persisted so a restart resumes rather than re-scanning.
   */
  private async backfillLoop(head: number): Promise<void> {
    const targetFloor = Math.max(0, head - this.config.indexer.backfillBlocks);
    const resumeFloor = this.meta.getNumber(META_BACKFILL_FLOOR);

    if (resumeFloor !== undefined && resumeFloor <= targetFloor) {
      this.logger.info("History backfill already complete", { targetFloor });
      return;
    }

    let top = resumeFloor !== undefined ? resumeFloor - 1 : head;
    const chunk = this.config.indexer.logChunkSize;

    this.logger.info("Starting history backfill (recent-first)", {
      from: top,
      to: targetFloor,
      blocks: top - targetFloor,
    });

    while (this.running && top >= targetFloor) {
      // Yield RPC to the live tail when lag is high (same policy as explorer history).
      const ok = await waitWhileDexLiveLagHigh(
        () => this.running,
        this.client,
        this.meta,
        this.logger,
        this.config.indexer.pollIntervalMs,
        "DEX history backfill",
      );
      if (!ok) return;

      const from = Math.max(targetFloor, top - chunk + 1);
      try {
        await this.processRange(from, top, { backfill: true });
        this.meta.setNumber(META_BACKFILL_FLOOR, from);
        const remaining = from - targetFloor;
        if (remaining > 0 && (from % (chunk * 20) < chunk)) {
          this.logger.info("Backfilling history", { at: from, remaining });
        }
        top = from - 1;
      } catch (err) {
        this.logger.error("Backfill cycle failed; backing off", {
          from,
          to: top,
          error: err instanceof Error ? err.message : String(err),
        });
        await this.sleep(this.config.indexer.pollIntervalMs);
      }
    }

    if (top < targetFloor) {
      this.logger.info("History backfill complete", { targetFloor });
    }
  }

  /**
   * Fetch, decode and dispatch all tracked logs in [from,to].
   * If the node rejects the range (too many results), split and retry.
   */
  private async processRange(from: number, to: number, opts: ProcessRangeOptions = {}): Promise<void> {
    let logs: Log[];
    try {
      logs = await this.client.getLogs({ fromBlock: from, toBlock: to, topics: [this.topics] });
    } catch (err) {
      if (from >= to) throw err;
      const mid = Math.floor((from + to) / 2);
      this.logger.debug("Splitting range after getLogs failure", { from, to, mid });
      await this.processRange(from, mid, opts);
      await this.processRange(mid + 1, to, opts);
      return;
    }

    if (logs.length === 0) {
      this.metrics?.recordBlocksProcessed?.(to - from + 1);
      return;
    }

    logs.sort((a, b) => a.blockNumber - b.blockNumber || a.index - b.index);

    const timestampFor = await this.buildTimestampResolver(logs);
    const events: DecodedEvent[] = [];
    for (const log of logs) {
      const decoded = this.decoder.decode(log);
      if (!decoded) continue;
      events.push({ ...decoded, ts: timestampFor(log.blockNumber) });
    }

    if (events.length === 0) return;

    const minBlock = events[0]!.block;
    const batchTs = events[events.length - 1]!.ts;

    // PairCreated first — provides token addresses without pool-state RPC.
    for (const event of events) {
      if (event.event === "PairCreated") {
        await this.dispatcher.dispatch(event);
      }
    }

    // Batch-resolve unknown pools before dispatch (live + backfill) so a dense
    // Swap window doesn't serialize hundreds of eth_calls inside each handler.
    const pairAddrs = PairService.pairContractsFromEvents(events);
    await this.pairService.ensureMany(
      pairAddrs,
      minBlock,
      batchTs,
      this.config.indexer.rpcMaxConcurrency,
    );

    const rest = events.filter((e) => e.event !== "PairCreated");
    const concurrency = opts.backfill
      ? this.config.indexer.backfillDispatchConcurrency
      : this.config.indexer.liveDispatchConcurrency;

    await mapWithConcurrency(rest, concurrency, (event) => this.dispatcher.dispatch(event));

    await this.dispatcher.flush();
    this.metrics?.recordBlocksProcessed?.(to - from + 1);
  }

  /** Sample the batch's block range endpoints and interpolate between them. */
  private async buildTimestampResolver(logs: Log[]): Promise<(block: number) => number> {
    const minBlock = logs[0]!.blockNumber;
    const maxBlock = logs[logs.length - 1]!.blockNumber;

    const tsMin = await this.client.getBlockTimestamp(minBlock);
    const tsMax = minBlock === maxBlock ? tsMin : await this.client.getBlockTimestamp(maxBlock);
    const slope = maxBlock > minBlock ? (tsMax - tsMin) / (maxBlock - minBlock) : 0;

    return (block: number) => Math.round(tsMin + slope * (block - minBlock));
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.timer = setTimeout(resolve, ms);
    });
  }
}
