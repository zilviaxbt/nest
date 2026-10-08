import type {
  IBackfillTracker,
  IChainClient,
  IIngestGapRepository,
  ILifecycle,
  ILogger,
  IMetaRepository,
  IngestGap,
  IngestGapSummary,
} from "../interfaces";
import {
  DEX_LIVE_LAG_RESUME_BLOCKS,
  DEX_LIVE_LAG_YIELD_BLOCKS,
  dexLiveLagGateStatus,
  waitWhileDexLiveLagHigh,
} from "../indexer/dexLivePriority";
import {
  EXPLORER_LAG_RESUME_BLOCKS,
  EXPLORER_LAG_YIELD_BLOCKS,
  type IExplorerLagGate,
} from "../indexer/explorerLagGate";
import { BackgroundWork } from "../lifecycle/BackgroundWork";
import type { ReplayGateMetrics, ReplayStatusMetrics } from "../monitoring/types";
import { BeyondHeadError } from "../rpc/FailoverChainClient";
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
 * Consecutive failures of ONE chunk before that chunk is parked. Reset by any
 * successful chunk (a gap that is making progress is not poisoned — it just
 * crossed an RPC hiccup). Without the cap, one range the node can never serve
 * (e.g. beyond a provider's history horizon) wedges the drain loop forever and
 * every gap behind it silently stops replaying. Only the failing chunk is
 * sidelined (2026-10-06): seven blocks the restored node cannot serve sit
 * inside a 5M-block range, and parking the row's whole remainder would have
 * sidelined ~346k healthy blocks behind them. A block past the endpoint's head
 * is not a failure and is never counted (see drain()). Exported for the
 * parking test.
 */
export const MAX_CHUNK_ATTEMPTS = 10;

/**
 * The owed range to drain next: the NEWEST one (highest to_block, then highest
 * from_block). Owner ruling 2026-10-07: replay recent stretches first — they are
 * the trades a visitor notices missing (the ~579k blocks skipped on the public
 * RPC around Oct 1, each morning's node-crawl skips), while the month-old ranges
 * keep their place in the ledger and drain whenever nothing newer is owed.
 * Within a range, chunks still go upward from from_block: the row is keyed by
 * its lower bound (see drain()), and recent ranges are small. A range recorded
 * while an older one is in hand goes first within a few chunks (drain() sets
 * the older one aside). Exported for the ordering tests.
 */
export function newestGap(owed: readonly IngestGap[]): IngestGap | undefined {
  let best: IngestGap | undefined;
  for (const g of owed) {
    if (!best || g.toBlock > best.toBlock || (g.toBlock === best.toBlock && g.fromBlock > best.fromBlock)) best = g;
  }
  return best;
}

/** Window over which ReplayStatus.chunksPerMin is measured. */
const CHUNK_RATE_WINDOW_MS = 5 * 60_000;
/** Longest stretch a park reason may run in the status (error strings can be huge). */
const PARK_REASON_MAX_CHARS = 300;

/**
 * In-memory picture of what the replayer is doing, for the ops snapshot: the
 * range and chunk in hand, chunk cadence, which gate (if any) it is blocked
 * in, and the last park. Pure bookkeeping — no I/O, no timers.
 */
export class ReplayStatus {
  private readonly startedAt: number;
  private activeRange: { from: number; to: number } | null = null;
  private chunkFrom: number | null = null;
  private lastChunkAt: number | null = null;
  private chunkTimes: number[] = [];
  private waitingOn: "dex" | "explorer" | null = null;
  private waitingSince: number | null = null;
  private lastGateAt: number | null = null;
  private lastParkAt: number | null = null;
  private lastParkReason: string | null = null;
  private backlog: ReplayStatusMetrics["backlog"] = null;

  constructor(
    private readonly chunkSize: number,
    private readonly now: () => number = Date.now,
  ) {
    this.startedAt = now();
  }

  public rangeStarted(from: number, to: number): void {
    this.activeRange = { from, to };
  }

  /** The row's lower bound moved (advance() re-keyed it). */
  public rangeAdvanced(from: number): void {
    if (this.activeRange) this.activeRange = { from, to: this.activeRange.to };
  }

  public rangeEnded(): void {
    this.activeRange = null;
    this.chunkFrom = null;
  }

  public gateEntered(gate: "dex" | "explorer"): void {
    this.waitingOn = gate;
    this.waitingSince = this.now();
  }

  public gateLeft(): void {
    this.waitingOn = null;
    this.waitingSince = null;
    this.lastGateAt = this.now();
  }

  public chunkStarted(from: number): void {
    this.chunkFrom = from;
  }

  public chunkCommitted(): void {
    const at = this.now();
    this.lastChunkAt = at;
    this.chunkTimes.push(at);
    this.pruneChunkTimes(at);
  }

  public parked(reason: string): void {
    this.lastParkAt = this.now();
    this.lastParkReason = reason.slice(0, PARK_REASON_MAX_CHARS);
  }

  public backlogReported(pendingRanges: number, pendingBlocks: number, parkedRanges: number): void {
    this.backlog = { pendingRanges, pendingBlocks, parkedRanges, at: this.now() };
  }

  /**
   * Snapshot, with the gate verdicts read LIVE from the gates themselves: a
   * hold happens inside the gate's own wait loop, which this class only sees
   * as "entered, not yet left".
   */
  public snapshot(explorerGate: IExplorerLagGate | undefined): ReplayStatusMetrics {
    const now = this.now();
    this.pruneChunkTimes(now);
    const dex = dexLiveLagGateStatus();
    const ex = explorerGate?.status?.() ?? null;
    let explorer: ReplayGateMetrics["explorer"];
    if (!explorerGate) explorer = null;
    else if (!ex) explorer = this.waitingOn === "explorer" ? "hold" : "pass";
    else if (ex.frozen) explorer = "stood-down";
    else explorer = ex.suppressed ? "hold" : "pass";
    const observed = [this.lastGateAt, this.waitingSince, dex.at, ex?.cachedAt ?? null].filter(
      (v): v is number => v !== null,
    );
    return {
      startedAt: this.startedAt,
      activeRange: this.activeRange ? { ...this.activeRange } : null,
      chunkFrom: this.chunkFrom,
      chunkSize: this.chunkSize,
      lastChunkAt: this.lastChunkAt,
      chunksPerMin: this.chunkTimes.length / (CHUNK_RATE_WINDOW_MS / 60_000),
      gate: {
        dex: dex.suppressed ? "hold" : "pass",
        dexLag: dex.lastLag,
        dexYield: DEX_LIVE_LAG_YIELD_BLOCKS,
        dexResume: DEX_LIVE_LAG_RESUME_BLOCKS,
        explorer,
        explorerLag: ex?.lag ?? null,
        explorerYield: EXPLORER_LAG_YIELD_BLOCKS,
        explorerResume: EXPLORER_LAG_RESUME_BLOCKS,
        waitingOn: this.waitingOn,
        waitingSince: this.waitingSince,
        at: observed.length > 0 ? Math.max(...observed) : null,
      },
      lastParkAt: this.lastParkAt,
      lastParkReason: this.lastParkReason,
      backlog: this.backlog ? { ...this.backlog } : null,
    };
  }

  private pruneChunkTimes(now: number): void {
    const cutoff = now - CHUNK_RATE_WINDOW_MS;
    let drop = 0;
    while (drop < this.chunkTimes.length && this.chunkTimes[drop] <= cutoff) drop++;
    if (drop > 0) this.chunkTimes = this.chunkTimes.slice(drop);
  }
}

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
  /** The pass in flight, for stop() to wait on. */
  private readonly background = new BackgroundWork();
  private readonly replay: ReplayStatus;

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
    /** Injectable clock for the status tests. */
    now: () => number = Date.now,
  ) {
    this.logger = logger.child("gap-replay");
    this.replay = new ReplayStatus(Math.max(1, config.indexer.gapReplayChunkSize), now);
  }

  /** What the replayer is doing right now. An arrow so it can be handed over as a thunk. */
  public readonly status = (): ReplayStatusMetrics => this.replay.snapshot(this.explorerGate);

  public async start(): Promise<void> {
    this.running = true;
    this.background.reset();
    this.schedule(START_DELAY_MS);
  }

  /**
   * Resolves once the chunk in flight has landed and moved its ledger row,
   * or failed and left the row where it was. The drain ends there.
   */
  public async stop(): Promise<void> {
    this.running = false;
    if (this.scheduled) {
      clearTimeout(this.scheduled);
      this.scheduled = undefined;
    }
    await this.background.settle();
  }

  /** unref'd so a pending pass never holds a shutdown open. */
  private schedule(delayMs: number): void {
    this.scheduled = setTimeout(() => this.background.run(() => this.pass()), delayMs);
    this.scheduled.unref?.();
  }

  /** One scheduled pass; re-arms itself while running (gaps arrive at runtime). */
  private async pass(): Promise<void> {
    try {
      await this.runOnce();
    } catch (err) {
      // A repository/RPC failure aborts this pass; the gap rows are still there
      // (delete-on-completion), so the next pass simply picks up where it died.
      this.background.logFailure(this.logger, "warn", "Gap replay pass failed; will retry", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    if (this.running) this.schedule(IDLE_POLL_MS);
  }

  /** Drain every pending gap once. Public so it can be driven directly under test. */
  public async runOnce(): Promise<void> {
    // Ranges the endpoint in use has not reached yet, by top block: drain()
    // sets one aside at the first block it is refused, and it waits out the
    // rest of this pass while older ranges drain. The next pass tries it again.
    const unreached = new Set<number>();
    while (this.running) {
      // Re-list each round: drain() re-keys its row as it advances, and new
      // gaps recorded mid-pass should be picked up before going idle. A parked
      // gap drops out of list(), so the loop moves on to the next range.
      await this.reportBacklog();
      const gap = newestGap((await this.gaps.list()).filter((g) => !unreached.has(g.toBlock)));
      if (!gap) return;
      try {
        await this.drain(gap, unreached);
      } finally {
        this.replay.rangeEnded();
      }
    }
  }

  /**
   * Read the backlog picture, publish it to the ops dashboard's campaign list
   * when a tracker is wired (production always wires one), and return it for
   * drain()'s newer-range check; undefined when the read failed. One cheap
   * aggregate query per call; failures are swallowed — reporting must never
   * interfere with draining.
   */
  private async reportBacklog(): Promise<IngestGapSummary | undefined> {
    try {
      const s = await this.gaps.summary();
      this.replay.backlogReported(s.pending, s.pendingBlocks, s.parked);
      if (!this.tracker) return s;

      const parkedNote = s.parked > 0 ? ` · ${s.parked.toLocaleString("en-US")} parked` : "";
      if (s.pending === 0) {
        this.tracker.complete("gap-backlog", `backlog clear${parkedNote}`);
        return s;
      }

      // progressPercent/current/total stay null: anything measured in this
      // process resets on restart (and the tracker would extrapolate an ETA
      // from it). Rate and ETA belong to the ledger's pending-blocks slope over
      // metrics history.
      this.tracker.update("gap-backlog", {
        status: "running",
        progressPercent: null,
        current: null,
        total: null,
        detail:
          `${s.pending.toLocaleString("en-US")} ranges · ` +
          `${s.pendingBlocks.toLocaleString("en-US")} blocks owed${parkedNote}`,
      });
      return s;
    } catch (err) {
      this.logger.debug("Backlog report skipped", {
        error: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    }
  }

  /**
   * Replay one gap chunk-by-chunk, persisting progress after every chunk. A
   * range the endpoint has not reached goes into `unreached` (see runOnce()).
   */
  private async drain(gap: IngestGap, unreached: Set<number>): Promise<void> {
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
    this.replay.rangeStarted(gap.fromBlock, gap.toBlock);
    while (this.running && from <= gap.toBlock) {
      // Cross-pipeline gate FIRST (2026-08-31): replay writes land on the same
      // saturated disk the explorer's catch-up needs, and they starved it.
      // Checked before the DEX gate so the DEX check — protecting the live
      // tail THIS process runs — is the freshest thing before the chunk
      // ingests. The gate caches its probe (15s), so per-chunk cost is
      // usually zero.
      if (this.explorerGate) {
        this.replay.gateEntered("explorer");
        let explorerOk: boolean;
        try {
          explorerOk = await this.explorerGate.waitWhileBehind(
            () => this.running,
            this.logger,
            this.config.indexer.pollIntervalMs,
            "Gap replay",
            (ms) => this.background.sleep(ms),
          );
        } finally {
          this.replay.gateLeft();
        }
        if (!explorerOk) return;
      }
      // Once per CHUNK, not once per block: the gate calls getBlockNumber(), so
      // a finer check would spend an RPC round trip asking permission for every
      // round trip of actual work (the FeeTierBackfiller lesson).
      this.replay.gateEntered("dex");
      let ok: boolean;
      try {
        ok = await waitWhileDexLiveLagHigh(
          () => this.running,
          this.client,
          this.meta,
          this.logger,
          this.config.indexer.pollIntervalMs,
          "Gap replay",
          (ms) => this.background.sleep(ms),
        );
      } finally {
        this.replay.gateLeft();
      }
      if (!ok) return;

      const to = Math.min(gap.toBlock, from + chunk - 1);
      this.replay.chunkStarted(from);
      try {
        await this.ingester.ingestRange(from, to);
      } catch (err) {
        if (!this.running) {
          // Stopped mid-chunk: not a failed attempt, never a reason to park.
          // The row is where it was, so the next boot replays this chunk.
          this.background.logFailure(this.logger, "warn", "Gap replay chunk interrupted by shutdown", {
            from,
            to,
            error: err instanceof Error ? err.message : String(err),
          });
          return;
        }
        // A block the endpoint has not reached: FailoverChainClient refuses it
        // rather than answer an empty log list. Nothing is wrong with the
        // range; the head is behind it, as on a lagging node the breaker went
        // back to while the fallback was failing. Counted as a failure, ten of
        // these parked it, a fresh skip-ahead included, and a parked range
        // waits for an operator while the DeFi list's reserve gate counts it.
        if (err instanceof BeyondHeadError) {
          unreached.add(gap.toBlock);
          this.logger.info("Skipped range lies past the chain head; set aside until the head reaches it", {
            from,
            to: gap.toBlock,
            head: err.head,
          });
          return;
        }
        attempts += 1;
        if (attempts >= MAX_CHUNK_ATTEMPTS) {
          const error = err instanceof Error ? err.message : String(err);
          this.replay.parked(error);
          if (to >= gap.toBlock) {
            // The failing chunk is the row's tail, so the row IS the chunk:
            // park it, keeping the row (the range is still owed — deleting
            // would be the silent loss this ledger exists to prevent). Loud on
            // purpose: parked means "an operator must look at this".
            await this.gaps.park(rowFrom, gap.toBlock);
            this.logger.error("Gap PARKED after repeated chunk failures — needs operator attention", {
              gapFrom: gap.fromBlock,
              gapTo: gap.toBlock,
              failedChunkFrom: from,
              failedChunkTo: to,
              attempts,
              error,
            });
            return;
          }
          // Sideline ONLY the chunk: the row keeps the remainder and the drain
          // goes on from the block after it; the chunk becomes its own row,
          // parked. Two statements — a crash between them leaves the chunk
          // PENDING under its own row, which is retried and re-parked, never
          // lost. The staged un-park releases it like any parked range.
          await this.gaps.advance(rowFrom, gap.toBlock, to + 1);
          await this.gaps.record({ fromBlock: from, toBlock: to, createdTs: gap.createdTs });
          await this.gaps.park(from, to);
          this.logger.error("Gap chunk PARKED after repeated failures; the rest of the range drains on — needs operator attention", {
            gapFrom: gap.fromBlock,
            gapTo: gap.toBlock,
            parkedFrom: from,
            parkedTo: to,
            attempts,
            error,
          });
          rowFrom = to + 1;
          from = to + 1;
          attempts = 0;
          this.replay.rangeAdvanced(rowFrom);
          continue;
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
      this.replay.chunkCommitted();

      if (to >= gap.toBlock) {
        // Fully drained — restarts owe nothing for this range.
        await this.gaps.delete(rowFrom, gap.toBlock);
        this.logger.info("Skipped range replayed", { from: gap.fromBlock, to: gap.toBlock });
      } else {
        await this.gaps.advance(rowFrom, gap.toBlock, to + 1);
        rowFrom = to + 1;
        this.replay.rangeAdvanced(rowFrom);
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
        const backlog = await this.reportBacklog();
        // The same read says whether a range newer than this one was recorded
        // meanwhile (a skip-ahead while a long range is in hand). It goes first
        // now, not once this range is done, which for the 5M-block range is
        // about eight days; this range's remainder stays owed under its
        // advanced key. The DeFi list's reserve gate counts a skip once it is
        // two hours old, so a skip left waiting gated every pool not traded
        // since.
        if (
          from <= gap.toBlock &&
          backlog?.newestPendingTo != null &&
          backlog.newestPendingTo > gap.toBlock &&
          (await this.headReached(backlog.newestPendingTo))
        ) {
          this.logger.info("Newer skipped range owed; replaying it before the rest of this one", {
            from,
            to: gap.toBlock,
            newestPendingTo: backlog.newestPendingTo,
          });
          // If it was set aside earlier in this pass, the head has reached it now.
          unreached.delete(backlog.newestPendingTo);
          return;
        }
      }
    }
  }

  /**
   * Whether the endpoint in use has reached `block`, which a newer range must
   * have before this one is set aside for it. A range past that head (a
   * lagging node the breaker went back to) would be refused at its first
   * chunk, so the range in hand keeps going instead. False when the head read
   * fails.
   */
  private async headReached(block: number): Promise<boolean> {
    try {
      return (await this.client.getBlockNumber()) >= block;
    } catch {
      return false;
    }
  }

  private sleep(ms: number): Promise<void> {
    return this.background.sleep(ms);
  }
}
