import type {
  IAbiRegistry,
  IBackfillTracker,
  IChainClient,
  ILifecycle,
  ILogDecoder,
  ILogger,
  IMetaRepository,
} from "../../interfaces";
import { BackgroundWork } from "../../lifecycle/BackgroundWork";
import type { LaunchConfig, Log } from "../../types";
import type { LaunchIndexer } from "./LaunchIndexer";

/** Marks which factory set the deep scan last completed for (re-runs if it changes). */
const META_KEY = "launchBackfillFor";
/** Blocks per getLogs request during the deep scan (address-filtered = cheap). */
const CHUNK = 50_000;
/** Wide probe window used to locate the newest launch quickly. */
const PROBE = 100_000;
/** Once the newest launch is found, collect this span behind it. */
const COLLECT_SPAN = 400_000;
/** Cap how many historical launches we enrich on first run. */
const MAX_LAUNCHES = 60;

/**
 * One-time deep scan for historical launches.
 *
 * The live poller only backfills a small recent window (BACKFILL_BLOCKS), but
 * NOXA launches can be far older than that. This runs once on first startup: it
 * probes backward to find the newest launch, collects a window behind it, and
 * feeds each into the LaunchIndexer (which persists it and resolves its pool).
 *
 * Address-filtered getLogs returns very few results even over huge ranges, so
 * this stays well within RPC rate limits. Runs in the background so it never
 * blocks startup, and marks itself done so restarts skip it (the live poller
 * keeps launches current thereafter).
 */
export class LaunchBackfiller implements ILifecycle {
  private readonly logger: ILogger;
  private readonly factories: string[];
  private readonly topic0: string | undefined;
  private running = false;
  /** The scan, for stop() to wait on. */
  private readonly background = new BackgroundWork();

  constructor(
    private readonly client: IChainClient,
    private readonly decoder: ILogDecoder,
    private readonly launchIndexer: LaunchIndexer,
    private readonly meta: IMetaRepository,
    registry: IAbiRegistry,
    private readonly config: LaunchConfig,
    logger: ILogger,
    private readonly tracker?: IBackfillTracker,
  ) {
    this.logger = logger.child("launch-backfill");
    this.factories = config.factories.map((f) => f.toLowerCase());
    this.topic0 = registry.topicsForEvents(["TokenLaunched"])[0];
  }

  public async start(): Promise<void> {
    if (this.factories.length === 0) {
      this.tracker?.skip("launches", "Launch factory not configured");
      this.logger.info("Skipped — LAUNCH_FACTORY_ADDRESS not set");
      return;
    }
    if (!this.topic0) {
      this.tracker?.skip("launches", "TokenLaunched ABI missing");
      this.logger.warn("Skipped — TokenLaunched ABI not registered");
      return;
    }
    if ((await this.meta.get(META_KEY)) === this.backfillKey()) {
      this.tracker?.markComplete("launches");
      this.logger.info("Skipped — already backfilled (live poller keeps launches current)");
      return;
    }
    this.running = true;
    this.background.reset();
    void this.background.track(this.run());
  }

  /** Stable identity of the current factory set, so config changes trigger a re-scan. */
  private backfillKey(): string {
    return [...this.factories].sort().join(",");
  }

  /** Resolves once the scan has stopped at its next chunk or launch (it is not marked done). */
  public async stop(): Promise<void> {
    this.running = false;
    await this.background.settle();
  }

  private async run(): Promise<void> {
    try {
      const head = await this.client.getBlockNumber();
      const floor = Math.max(0, head - this.config.lookbackBlocks);
      this.tracker?.start("launches", head - floor, `Scanning blocks ${floor.toLocaleString()}–${head.toLocaleString()}`);
      this.logger.info("Scanning for historical launches", { head, floor });

      const newest = await this.findNewestLaunchBlock(head, floor);
      // A stop cuts the probe and the collection short: an empty or partial
      // result then says nothing about the chain, so it must not mark the
      // scan done (the next boot re-runs it).
      if (!this.running) return;
      if (newest === null) {
        this.logger.info("No historical launches found in lookback window");
        await this.meta.set(META_KEY, this.backfillKey());
        this.tracker?.complete("launches", "No launches in lookback window");
        return;
      }

      const start = Math.max(floor, newest - COLLECT_SPAN);
      this.tracker?.update("launches", { detail: "Collecting launch logs", progressPercent: 40 });
      const logs = await this.getLogsChunked(start, newest);
      if (!this.running) return;

      // Newest first, de-duped by token; enrich only the most recent MAX_LAUNCHES.
      logs.sort((a, b) => b.blockNumber - a.blockNumber || b.index - a.index);
      const seen = new Set<string>();
      const selected: Log[] = [];
      for (const log of logs) {
        const decoded = this.decoder.decode(log);
        const token = String(decoded?.args.token ?? "").toLowerCase();
        if (!decoded || !token || seen.has(token)) continue;
        seen.add(token);
        selected.push(log);
        if (selected.length >= MAX_LAUNCHES) break;
      }

      for (let i = 0; i < selected.length; i++) {
        if (!this.running) break;
        const log = selected[i];
        const decoded = this.decoder.decode(log);
        if (!decoded) continue;
        const ts = await this.client.getBlockTimestamp(log.blockNumber).catch(() => 0);
        await this.launchIndexer.handleEvent({ ...decoded, ts });
        this.tracker?.update("launches", {
          current: i + 1,
          total: selected.length,
          progressPercent: 60 + ((i + 1) / selected.length) * 40,
          detail: `Indexing launch ${i + 1}/${selected.length}`,
        });
      }

      if (!this.running) return;
      await this.meta.set(META_KEY, this.backfillKey());
      this.tracker?.complete("launches", `${selected.length} launches indexed`);
    } catch (err) {
      this.tracker?.fail("launches", err instanceof Error ? err.message : String(err));
      this.background.logFailure(this.logger, "error", "Launch backfill failed (will retry on next restart)", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** Probe backward in wide windows until the newest launch block is found. */
  private async findNewestLaunchBlock(head: number, floor: number): Promise<number | null> {
    let end = head;
    while (end >= floor && this.running) {
      const from = Math.max(floor, end - PROBE + 1);
      const logs = await this.getLogsChunked(from, end);
      if (logs.length > 0) {
        return logs.reduce((max, l) => Math.max(max, l.blockNumber), 0);
      }
      if (from === floor) break;
      end = from - 1;
    }
    return null;
  }

  /** Fetch factory logs in [from,to], splitting on RPC range rejections. */
  private async getLogsChunked(from: number, to: number): Promise<Log[]> {
    const out: Log[] = [];
    let cursor = from;
    while (cursor <= to && this.running) {
      const chunkEnd = Math.min(to, cursor + CHUNK - 1);
      try {
        const logs = await this.client.getLogs({
          fromBlock: cursor,
          toBlock: chunkEnd,
          address: this.factories,
          topics: this.topic0 ? [this.topic0] : undefined,
        });
        out.push(...logs);
      } catch (err) {
        if (chunkEnd > cursor) {
          const mid = Math.floor((cursor + chunkEnd) / 2);
          out.push(...(await this.getLogsChunked(cursor, mid)));
          out.push(...(await this.getLogsChunked(mid + 1, chunkEnd)));
        } else {
          this.logger.warn("getLogs failed for single-block range; skipping", {
            block: cursor,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      cursor = chunkEnd + 1;
    }
    return out;
  }
}
