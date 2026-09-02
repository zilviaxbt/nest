import type {
  IBackfillTracker,
  IChainClient,
  IIngestGapRepository,
  ILifecycle,
  ILogger,
  IMetaRepository,
  IngestGap,
} from "../interfaces";
import { waitWhileDexLiveLagHigh } from "../indexer/dexLivePriority";
import type { IExplorerLagGate } from "../indexer/explorerLagGate";
import type { AppConfig } from "../types";

/**
 * Ingests a block range through the standard fetch/decode/dispatch/flush
 * pipeline. Satisfied by LogPoller.ingestRange — an interface seam so tests can
 * drive the replayer without a chain.
 */
export interface IRangeIngester {
  ingestRange(from: number, to: number): Promise<void>;
}

/** Staggered behind the other startup backfills (same rationale as fee tiers). */
const START_DELAY_MS = 40_000;
/** Between drain passes — new gaps appear whenever the live tail skips ahead. */
const IDLE_POLL_MS = 60_000;
/**
 * Consecutive failures of ONE chunk before the whole gap is parked. Reset by
 * any successful chunk (a gap that is making progress is not poisoned — it just
 * crossed an RPC hiccup). Without the cap, one range the node can never serve
 * (e.g. beyond a provider's history horizon) wedges the drain loop forever and
 * every gap behind it silently stops replaying. Exported for the parking test.
 */
export const MAX_CHUNK_ATTEMPTS = 10;

/**
 * Replays the block ranges the live tail skipped over, making skip-ahead
 * lossless.
 *
 * When live lag blows past MAX_LIVE_CATCHUP_BLOCKS, LogPoller rewrites the
 * watermark to near-head so the API stays responsive — and records the range it
 * jumped over in `ingest_gaps`. Nothing else ever revisits those blocks (the
 * history backfill only walks DOWN from its boot floor), so without this
 * service their trades would be permanently missing from every table.
 *
 * Draining goes through the SAME ingestion path as live blocks
 * (LogPoller.ingestRange), chunked at the configured log chunk size. That is
 * safe to run over ranges that partially overlap ingested data because the
 * pipeline itself dedupes: swaps collapse on their PK and SwapIndexer feeds the
 * additive rollups only the rows the insert reported as genuinely new. Progress
 * is persisted per chunk (the gap's lower bound advances; the row is deleted
 * when drained), so a restart resumes mid-gap instead of re-scanning.
 *
 * Follows the FeeTierBackfiller lifecycle shape, including consulting the
 * live-lag gate once per CHUNK — the gate costs a getBlockNumber round trip,
 * and the live tail it protects is exactly what replay competes with for RPC.
 */
export class GapReplayer implements ILifecycle {
  private readonly logger: ILogger;
  /**
   * Cancellation flag, not a started flag — `stop()` clears it to abandon a
   * pass mid-flight. It starts true so `runOnce()` is a self-contained pass
   * rather than something that silently no-ops unless `start()` scheduled it.
   */
  private running = true;
  private scheduled?: ReturnType<typeof setTimeout>;

  /**
   * Session-relative drain baseline: the largest pending-blocks figure this
   * process has seen. Progress % is measured against it, so the bar shows
   * "how much of what I found have I cleared" and re-anchors upward when new
   * gaps are minted (or a parked batch is released) mid-drain. The tracker
   * derives its own ETA from how current/total move over time.
   */
  private baselineBlocks = 0;

  constructor(
    private readonly gaps: IIngestGapRepository,
    private readonly ingester: IRangeIngester,
    private readonly client: IChainClient,
    private readonly meta: IMetaRepository,
    private readonly config: AppConfig,
    logger: ILogger,
    private readonly tracker?: IBackfillTracker,
    /**
     * Cross-pipeline gate (2026-08-31): replay writes starved the EXPLORER's
     * catch-up on the shared disk. Optional so existing tests stay unchanged;
     * production always wires it (Application.ts).
     */
    private readonly explorerGate?: IExplorerLagGate,
  ) {
    this.logger = logger.child("gap-replay");
  }

  public async start(): Promise<void> {
    this.running = true;
    this.schedule(START_DELAY_MS);
  }

  public async stop(): Promise<void> {
    this.running = false;
    if (this.scheduled) {
      clearTimeout(this.scheduled);
      this.scheduled = undefined;
    }
  }

  /** unref'd so a pending pass never holds a shutdown open. */
  private schedule(delayMs: number): void {
    this.scheduled = setTimeout(() => void this.pass(), delayMs);
    this.scheduled.unref?.();
  }

  /** One scheduled pass; re-arms itself while running (gaps arrive at runtime). */
  private async pass(): Promise<void> {
    try {
      await this.runOnce();
    } catch (err) {
      // A repository/RPC failure aborts this pass; the gap rows are still there
      // (delete-on-completion), so the next pass simply picks up where it died.
      this.logger.warn("Gap replay pass failed; will retry", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    if (this.running) this.schedule(IDLE_POLL_MS);
  }

  /** Drain every pending gap once. Public so it can be driven directly under test. */
  public async runOnce(): Promise<void> {
    while (this.running) {
      // Re-list each round: drain() re-keys its row as it advances, and new
      // gaps recorded mid-pass should be picked up before going idle. A parked
      // gap drops out of list(), so the loop moves on to the next range.
      await this.reportBacklog();
      const gap = (await this.gaps.list())[0];
      if (!gap) return;
      await this.drain(gap);
    }
  }

  /**
   * Publish the backlog picture to the ops dashboard's campaign list. One
   * cheap aggregate query per call; failures are swallowed — reporting must
   * never interfere with draining.
   */
  private async reportBacklog(): Promise<void> {
    if (!this.tracker) return;
    try {
      const s = await this.gaps.summary();
      if (s.pendingBlocks > this.baselineBlocks) this.baselineBlocks = s.pendingBlocks;

      const parkedNote = s.parked > 0 ? ` · ${s.parked.toLocaleString("en-US")} parked` : "";
      if (s.pending === 0) {
        this.baselineBlocks = 0;
        this.tracker.complete("gap-backlog", `backlog clear${parkedNote}`);
        return;
      }

      this.tracker.update("gap-backlog", {
        status: "running",
        progressPercent:
          this.baselineBlocks > 0
            ? Math.max(0, Math.min(100, (1 - s.pendingBlocks / this.baselineBlocks) * 100))
            : null,
        current: this.baselineBlocks - s.pendingBlocks,
        total: this.baselineBlocks,
        detail:
          `${s.pending.toLocaleString("en-US")} ranges · ` +
          `${s.pendingBlocks.toLocaleString("en-US")} blocks owed${parkedNote}`,
      });
    } catch (err) {
      this.logger.debug("Backlog report skipped", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** Replay one gap chunk-by-chunk, persisting progress after every chunk. */
  private async drain(gap: IngestGap): Promise<void> {
    // The REPLAY chunk, not the live one. Using logChunkSize here meant any
    // gap smaller than a chunk got a single gate check and then no yield point
    // for its entire range — see gapReplayChunkSize in config/env.ts for the
    // 31-minute stall that caused. Smaller chunks guarantee that
    // min(chunk, gapSize) is never the whole gap.
    const chunk = Math.max(1, this.config.indexer.gapReplayChunkSize);
    this.logger.info("Replaying skipped range", {
      from: gap.fromBlock,
      to: gap.toBlock,
      blocks: gap.toBlock - gap.fromBlock + 1,
    });

    let from = gap.fromBlock;
    // The persisted row's current lower bound — advance() re-keys the row, so
    // every advance/delete/park after the first must address the moved key.
    let rowFrom = gap.fromBlock;
    let attempts = 0;
    let chunksSinceReport = 0;
    while (this.running && from <= gap.toBlock) {
      // Cross-pipeline gate FIRST (2026-08-31): replay writes land on the same
      // saturated disk the explorer's catch-up needs, and they starved it.
      // Checked before the DEX gate so the DEX check — protecting the live
      // tail THIS process runs — is the freshest thing before the chunk
      // ingests. The gate caches its probe (15s), so per-chunk cost is
      // usually zero.
      if (this.explorerGate) {
        const explorerOk = await this.explorerGate.waitWhileBehind(
          () => this.running,
          this.logger,
          this.config.indexer.pollIntervalMs,
          "Gap replay",
        );
        if (!explorerOk) return;
      }
      // Once per CHUNK, not once per block: the gate calls getBlockNumber(), so
      // a finer check would spend an RPC round trip asking permission for every
      // round trip of actual work (the FeeTierBackfiller lesson).
      const ok = await waitWhileDexLiveLagHigh(
        () => this.running,
        this.client,
        this.meta,
        this.logger,
        this.config.indexer.pollIntervalMs,
        "Gap replay",
      );
      if (!ok) return;

      const to = Math.min(gap.toBlock, from + chunk - 1);
      try {
        await this.ingester.ingestRange(from, to);
      } catch (err) {
        attempts += 1;
        if (attempts >= MAX_CHUNK_ATTEMPTS) {
          // Sideline the WHOLE gap, keeping its row (the range is still owed —
          // deleting would be the silent loss this ledger exists to prevent).
          // Loud on purpose: parked means "an operator must look at this".
          await this.gaps.park(rowFrom, gap.toBlock);
          this.logger.error("Gap PARKED after repeated chunk failures — needs operator attention", {
            gapFrom: gap.fromBlock,
            gapTo: gap.toBlock,
            failedChunkFrom: from,
            failedChunkTo: to,
            attempts,
            error: err instanceof Error ? err.message : String(err),
          });
          return;
        }
        this.logger.warn("Gap replay chunk failed; backing off", {
          from,
          to,
          attempt: attempts,
          error: err instanceof Error ? err.message : String(err),
        });
        await this.sleep(this.config.indexer.pollIntervalMs);
        continue; // retry the same chunk — progress below only moves on success
      }
      attempts = 0;

      if (to >= gap.toBlock) {
        // Fully drained — restarts owe nothing for this range.
        await this.gaps.delete(rowFrom, gap.toBlock);
        this.logger.info("Skipped range replayed", { from: gap.fromBlock, to: gap.toBlock });
      } else {
        await this.gaps.advance(rowFrom, gap.toBlock, to + 1);
        rowFrom = to + 1;
      }
      from = to + 1;
      // Keep the dashboard bar moving through LONG ranges (an un-parked
      // million-block gap would otherwise freeze it for the whole range).
      // Every 5 chunks ≈ a few minutes of work under the yield cycle — one
      // cheap aggregate query each, and the card never looks stalled while
      // the drain is actually eating (the 25-chunk cadence did, 2026-08-25).
      chunksSinceReport += 1;
      if (chunksSinceReport >= 5) {
        chunksSinceReport = 0;
        await this.reportBacklog();
      }
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
