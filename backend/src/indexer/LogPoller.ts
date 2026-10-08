import type {
  BlockSource,
  IAbiRegistry,
  IChainClient,
  IEventDispatcher,
  IIngestGapRepository,
  ILifecycle,
  ILogDecoder,
  ILogger,
  IMetaRepository,
  IMetrics,
} from "../interfaces";
import { BackgroundWork } from "../lifecycle/BackgroundWork";
import { PairService } from "../services/PairService";
import type { AppConfig, DecodedEvent, Log } from "../types";
import { mapWithConcurrency } from "../utils/concurrency";
import {
  DEX_LIVE_LAG_YIELD_BLOCKS,
  META_DEX_BACKFILL_FLOOR,
  META_DEX_LAST_BLOCK,
  waitWhileDexLiveLagHigh,
} from "./dexLivePriority";

const META_LAST_BLOCK = META_DEX_LAST_BLOCK;
const META_BACKFILL_FLOOR = META_DEX_BACKFILL_FLOOR;

/**
 * Blocks the live tail covers on a cold start / skip-ahead (history fills gaps).
 *
 * INVARIANT: the skip floor must land BELOW {@link DEX_LIVE_LAG_YIELD_BLOCKS}.
 * Every gated job (DEX history backfill, swap archive, explorer history) only
 * resumes once live lag drops under that threshold, and immediately after a
 * skip the lag IS this value plus CONFIRMATIONS. The old independent constant
 * of 800 landed every skip above the 500-block gate, so gated jobs could never
 * resume and lag sawtoothed between ~900 and ~2100 forever. Deriving it from
 * the gate (with 100 blocks of headroom for CONFIRMATIONS) keeps the invariant
 * true even if the threshold is retuned. Exported for the invariant test.
 */
export const LIVE_WARMUP_BLOCKS = DEX_LIVE_LAG_YIELD_BLOCKS - 100;
/**
 * If the live cursor is farther behind than this, skip ahead to head - warmup.
 * Checked continuously (not only at boot) so a dense getLogs window can't bury
 * the tail while the chain keeps producing ~10 blk/s.
 */
export const MAX_LIVE_CATCHUP_BLOCKS = 1_500;
/** Live getLogs windows — keep small so the watermark advances every few seconds. */
const LIVE_LOG_CHUNK_BLOCKS = 100;
/**
 * During catch-up, refetch the chain head at most once per this many windows.
 * A stale head only yields a smaller/equal target — never one past the true
 * head — so reusing it is always safe; this bound just keeps the target from
 * drifting too far behind a chain producing ~10 blk/s.
 */
const HEAD_REFRESH_WINDOWS = 10;
/**
 * If the live loop completes no iteration for this long, it is presumed parked
 * on an await that will never settle and is relaunched from the persisted
 * watermark. 2026-09-20: the box's hypervisor reboot killed every pooled PG
 * connection at once and the loop's in-flight gap write waited forever in
 * pg-pool's acquire queue — two hours of zero ingestion inside a process whose
 * every OTHER lifecycle ran normally. The pool now bounds acquisition waits
 * (PgDatabase); this watchdog is the belt over that suspender: whatever
 * unknown await parks next, ingestion returns within minutes. The abandoned
 * loop is invalidated by generation, so a late wake-up can never fight the
 * replacement over the cursor or drag the watermark backward.
 */
// Tuned 5 → 15 min after the first live firing (2026-09-21 07:40Z): during
// the daily 07:00-07:50Z host-snapshot window, WAL-saturated flushes ran
// 5.4-11.5 minutes while making real progress — slow, not parked. With the
// pool acquire timeout in place a true park can no longer be silent (it
// throws, the loop backs off, the heartbeat resumes), so multi-minute
// silence almost always means a slow in-flight write. 15 minutes clears the
// worst observed persist while still catching unknown non-DB hangs fast.
export const LIVE_STALL_RELAUNCH_MS = 15 * 60_000;
/** How often the watchdog looks at the heartbeat. */
const WATCHDOG_TICK_MS = 60_000;

interface ProcessRangeOptions {
  backfill?: boolean;
  /**
   * Which meter the committed blocks count toward. Defaults from `backfill`
   * (true = gap replay, false = live tail); the backward history loop also
   * runs with backfill:true and must say "history" explicitly.
   */
  source?: BlockSource;
  /**
   * An already-issued getLogs fetch covering EXACTLY [from, to] (live pipeline
   * prefetch). On rejection the normal split path takes over with fresh fetches.
   */
  prefetchedLogs?: Promise<Log[]>;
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
  /** Deferred-start timer used when the initial chain-head fetch is rate-limited. */
  private startTimer: NodeJS.Timeout | undefined;
  /** Monotonic token: only the newest live loop may move the cursor/watermark. */
  private liveGen = 0;
  /** Wall clock of the current live loop's last completed iteration start. */
  private lastLiveBeatMs = 0;
  private watchdogTimer: NodeJS.Timeout | undefined;
  /**
   * The loops and a deferred start, for stop() to wait on. A live loop the
   * watchdog abandoned is forgotten here: it is parked on an await that may
   * never settle, and the generation guard already keeps it off the watermark.
   */
  private readonly background = new BackgroundWork();
  private liveRun: Promise<void> | undefined;

  constructor(
    private readonly client: IChainClient,
    private readonly decoder: ILogDecoder,
    private readonly dispatcher: IEventDispatcher,
    private readonly pairService: PairService,
    private readonly meta: IMetaRepository,
    /** Skipped-range ledger — written at skip-ahead, drained by GapReplayer. */
    private readonly gaps: IIngestGapRepository,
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
    this.background.reset();

    if (process.env.INDEXER_PAUSED === "1" || process.env.INDEXER_PAUSED === "true") {
      this.logger.warn("Indexer paused via INDEXER_PAUSED — API-only mode");
      return;
    }

    this.watchdogTimer = setInterval(() => this.checkLiveHeartbeat(), WATCHDOG_TICK_MS);
    this.watchdogTimer.unref?.();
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
    let resumeFrom: number | undefined;
    try {
      head = await this.client.getBlockNumber();
      // The resume watermark is a Postgres read, and the DB can lag a booting
      // process by minutes (box reboot, WG tunnel re-forming). Before this sat
      // inside the guard, a throw here killed ingestion for the LIFE of the
      // process while every other lifecycle ran on — same defer-and-retry as
      // a rate-limited RPC.
      resumeFrom = await this.meta.getNumber(META_LAST_BLOCK);
    } catch (err) {
      const delayMs = Math.min(60_000, 5_000 * attempt);
      this.logger.warn(
        "Startup dependency unavailable (RPC rate-limited, or DB still coming up?); deferring ingestion",
        {
          attempt,
          retryInMs: delayMs,
          error: err instanceof Error ? err.message : String(err),
        },
      );
      this.startTimer = setTimeout(() => {
        this.background.run(() => this.beginIngestion(attempt + 1));
      }, delayMs);
      return;
    }
    let liveStart =
      resumeFrom !== undefined ? resumeFrom + 1 : Math.max(0, head - LIVE_WARMUP_BLOCKS);

    if (head - liveStart > MAX_LIVE_CATCHUP_BLOCKS) {
      const skippedTo = Math.max(0, head - LIVE_WARMUP_BLOCKS);
      try {
        // Persist the skipped range BEFORE the watermark moves. A crash between
        // the two re-derives the same skip on restart and re-records it (the
        // (from_block, to_block) key and idempotent replay absorb the overlap);
        // moving the watermark first would lose the range silently.
        await this.gaps.record({
          fromBlock: liveStart,
          toBlock: skippedTo - 1,
          createdTs: Math.floor(Date.now() / 1000),
        });
        this.logger.warn("Live cursor too far behind — skipping ahead so API stays responsive", {
          head,
          resumeFrom: liveStart,
          lagBlocks: head - liveStart,
          skippedTo,
          gapRecorded: true,
        });
        // Watermark write can fail now that meta is Postgres-backed; only move
        // the local cursor once it landed, so a failure really does fall into
        // the "start behind" path below with liveStart untouched.
        await this.meta.setNumber(META_LAST_BLOCK, Math.max(0, skippedTo - 1));
        liveStart = skippedTo;
      } catch (err) {
        // Recording failed (DB hiccup): skipping anyway would lose the range,
        // so start behind instead — liveLoop's own skip-ahead branch retries
        // the record through the normal live backoff path on its first pass.
        this.logger.error("Could not record skip-ahead gap; starting behind instead", {
          from: liveStart,
          to: skippedTo - 1,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    this.logger.info("Starting ingestion", {
      head,
      liveStart,
      mode: resumeFrom !== undefined ? "resume" : "cold-start",
      backfillBlocks: this.config.indexer.backfillBlocks,
      backfillDispatchConcurrency: this.config.indexer.backfillDispatchConcurrency,
    });

    const gen = ++this.liveGen;
    this.lastLiveBeatMs = Date.now();
    this.launchLive(liveStart, gen);
    void this.background.track(this.backfillLoop(head));
  }

  /**
   * Resolves once the loops have finished what they were doing. The live
   * window in flight completes, its watermark write included (or fails and
   * leaves the watermark where it was); a loop that is sleeping or paused at
   * the lag gate exits at once.
   */
  public async stop(): Promise<void> {
    this.running = false;
    if (this.startTimer) {
      clearTimeout(this.startTimer);
      this.startTimer = undefined;
    }
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = undefined;
    }
    await this.background.settle();
    this.logger.info("Stopped");
  }

  /** Start the live loop for `gen`; the loop it replaces is no longer waited for. */
  private launchLive(startBlock: number, gen: number): void {
    if (this.liveRun) this.background.forget(this.liveRun);
    this.liveRun = this.background.track(this.liveLoop(startBlock, gen));
  }

  /**
   * Dead-man switch for the live loop. An iteration normally completes in
   * seconds (a 100-block window, or a poll-interval sleep at the tip), so a
   * multi-minute silence means the loop is parked on an await that will never
   * settle — not merely slow. Relaunch from the persisted watermark; the
   * abandoned loop is invalidated via {@link liveGen} and, if its stuck
   * promise ever resolves, exits at the generation guard without touching the
   * watermark (its in-flight window's data dedupes on the swaps PK like any
   * replay).
   */
  private checkLiveHeartbeat(): void {
    if (!this.running || this.lastLiveBeatMs === 0) return; // ingestion paused or not begun
    const silentMs = Date.now() - this.lastLiveBeatMs;
    if (silentMs < LIVE_STALL_RELAUNCH_MS) return;
    // Reset the beat first: one relaunch per stall window, even if the
    // relaunch itself fails and has to wait for the next window to retry.
    this.lastLiveBeatMs = Date.now();
    this.logger.error("Live loop heartbeat lost — relaunching from the persisted watermark", {
      silentMs,
      abandonedGen: this.liveGen,
    });
    this.background.run(() => this.relaunchLive());
  }

  private async relaunchLive(): Promise<void> {
    // Invalidate the parked loop BEFORE any await, so if its stuck promise
    // settles mid-relaunch it exits at the generation guard instead of racing
    // the replacement over the cursor.
    const gen = ++this.liveGen;
    try {
      const resumeFrom = await this.meta.getNumber(META_LAST_BLOCK);
      const head = await this.client.getBlockNumber();
      const liveStart =
        resumeFrom !== undefined ? resumeFrom + 1 : Math.max(0, head - LIVE_WARMUP_BLOCKS);
      this.lastLiveBeatMs = Date.now();
      // If the stall left us far behind, the loop's own skip-ahead valve
      // records the gap and jumps — the exact path the completeness tests pin.
      this.launchLive(liveStart, gen);
    } catch (err) {
      this.logger.error("Live loop relaunch failed; the watchdog will retry", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** Live tail: process forward from `cursor`, then poll for new blocks. */
  private async liveLoop(startBlock: number, gen: number): Promise<void> {
    // Brief delay so Express can bind and serve before catch-up work begins.
    await this.sleep(750);
    let cursor = startBlock;

    // Known chain head, reused across catch-up windows. The previous target
    // stays valid for many 100-block windows, and a stale head only yields a
    // smaller/equal target — never one past the true head — so the
    // CONFIRMATIONS arithmetic is unaffected and we save one paced RPC round
    // trip per window. Refetched once the cursor reaches the known target
    // (which every at-tip iteration does) or after HEAD_REFRESH_WINDOWS
    // windows, whichever comes first.
    let head = -1;
    let windowsSinceHead = 0;

    // One-deep getLogs pipeline: while window W decodes/dispatches/flushes,
    // the fetch for W+1 is already in flight, overlapping the two halves of
    // the hottest loop in the backend instead of running them back to back.
    let prefetch: { from: number; to: number; logs: Promise<Log[]> } | undefined;

    while (this.running && gen === this.liveGen) {
      this.lastLiveBeatMs = Date.now();
      try {
        if (cursor > head - this.config.indexer.confirmations || windowsSinceHead >= HEAD_REFRESH_WINDOWS) {
          head = await this.client.getBlockNumber();
          windowsSinceHead = 0;
        }
        const target = head - this.config.indexer.confirmations;

        // Skip ahead if a slow/dense window let lag blow out mid-run.
        if (cursor <= target && target - cursor > MAX_LIVE_CATCHUP_BLOCKS) {
          const skippedTo = Math.max(cursor, target - LIVE_WARMUP_BLOCKS + 1);
          // Persist the skipped range BEFORE the watermark rewrite, so a crash
          // (or DB error — a throw here OR from the watermark write lands in
          // the catch below and retries with the cursor unmoved; the gap
          // re-record collapses on its key) between the two can never lose the
          // range silently. GapReplayer drains it through this same pipeline.
          await this.gaps.record({
            fromBlock: cursor,
            toBlock: skippedTo - 1,
            createdTs: Math.floor(Date.now() / 1000),
          });
          this.logger.warn("Live cursor too far behind — skipping ahead so API stays responsive", {
            head,
            resumeFrom: cursor,
            lagBlocks: target - cursor + this.config.indexer.confirmations,
            skippedTo,
            gapRecorded: true,
          });
          // Superseded while awaiting the gap write? The replacement loop owns
          // the watermark now; the extra gap record collapses on its key.
          if (gen !== this.liveGen) return;
          await this.meta.setNumber(META_LAST_BLOCK, Math.max(0, skippedTo - 1));
          cursor = skippedTo;
          prefetch = undefined; // the prefetched window is now behind the cursor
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

        // Adopt the prefetched fetch only when it covers EXACTLY this window;
        // anything else (skip-ahead, resized window) is dropped unused.
        let prefetchedLogs: Promise<Log[]> | undefined;
        if (prefetch && prefetch.from === cursor && prefetch.to === to) {
          prefetchedLogs = prefetch.logs;
        }
        prefetch = undefined;

        // Issue W+1's fetch before processing W so it overlaps decode/dispatch/
        // flush. Only full windows are worth prefetching: a partial window means
        // we are at the tip, where the next bounds depend on a head we have not
        // fetched yet and the fetch would likely be discarded.
        const nextFrom = to + 1;
        const nextTo = nextFrom + liveChunk - 1;
        if (nextTo <= target) {
          const logs = this.client.getLogs({ fromBlock: nextFrom, toBlock: nextTo, topics: [this.topics] });
          // Pre-attach a no-op rejection handler: the fetch can reject while W
          // is still flushing (or after being discarded), and an unawaited
          // rejection is fatal in Node. Awaiting `logs` later still throws.
          logs.catch(() => {});
          prefetch = { from: nextFrom, to: nextTo, logs };
        }

        // Watermark strictly AFTER a fully successful dispatch+flush (the P0
        // success-only rule), and OUTSIDE the flush transaction on purpose:
        // both writes now live in the same Postgres WAL stream, so with
        // synchronous_commit=off a crash can only lose a WAL suffix — it can
        // drop the watermark while keeping the data (harmless: the window
        // replays and dedupes on the swaps PK / fresh-only rollup feed), but
        // never keep a watermark whose data vanished. Skip-ahead is the one
        // deliberate exception, and it records the gap first.
        await this.processRange(cursor, to, { backfill: false, prefetchedLogs });
        // A loop revived from a years-long park must never write a watermark
        // BEHIND the replacement's progress; the window it just processed
        // dedupes on the swaps PK like any replay.
        if (gen !== this.liveGen) return;
        await this.meta.setNumber(META_LAST_BLOCK, to);
        cursor = to + 1;
        windowsSinceHead++;
        if ((to & 0x3ff) < liveChunk) {
          this.logger.info("Live catch-up", { at: to, behind: Math.max(0, target - to) });
        }
        await new Promise<void>((r) => setImmediate(r));
      } catch (err) {
        // Back off and refetch cleanly. A prefetch issued into the same RPC
        // hiccup has most likely failed too; keeping it would only trigger a
        // pointless bisect of a range that a fresh fetch handles whole.
        // Interrupted by shutdown, the window simply ends here: the watermark
        // write above never ran, so the next boot resumes at this window.
        prefetch = undefined;
        this.background.logFailure(this.logger, "error", "Live poll cycle failed; backing off", {
          error: err instanceof Error ? err.message : String(err),
        });
        await this.sleep(this.config.indexer.pollIntervalMs);
      }
    }
  }

  /**
   * History backfill: walk backward from the head across the configured window so
   * recent (high-value) activity is indexed first. One-shot; floor progress is
   * persisted so a restart resumes rather than re-scanning. Each chunk is
   * flushed before the chunk below it, so a swap valued at its own time's
   * ETH/USD rate is valued from its own chunk's reference trades alone
   * (SwapIndexer.valueAtTradeRate).
   */
  private async backfillLoop(head: number): Promise<void> {
    const targetFloor = Math.max(0, head - this.config.indexer.backfillBlocks);
    const resumeFloor = await this.meta.getNumber(META_BACKFILL_FLOOR);

    if (resumeFloor !== undefined && resumeFloor <= targetFloor) {
      this.logger.info("History backfill already complete", { targetFloor });
      return;
    }

    let top = resumeFloor !== undefined ? resumeFloor - 1 : head;
    // The REPLAY chunk, not the live one: this loop is gated background
    // ingestion through the same processRange as GapReplayer, and it had the
    // identical defect — one gate check per logChunkSize (4,000) blocks, so a
    // dense region became a single uninterruptible call that starved the
    // event loop (the 2026-08-24 stall was this shape at 1,223 blocks;
    // 4,000 is worse). Small chunks put a yield point between every piece.
    const chunk = this.config.indexer.gapReplayChunkSize;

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
        (ms) => this.background.sleep(ms),
      );
      if (!ok) return;

      const from = Math.max(targetFloor, top - chunk + 1);
      try {
        await this.processRange(from, top, { backfill: true, source: "history" });
        await this.meta.setNumber(META_BACKFILL_FLOOR, from);
        const remaining = from - targetFloor;
        if (remaining > 0 && (from % (chunk * 20) < chunk)) {
          this.logger.info("Backfilling history", { at: from, remaining });
        }
        top = from - 1;
      } catch (err) {
        this.background.logFailure(this.logger, "error", "Backfill cycle failed; backing off", {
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
   * Ingest [from, to] through the exact pipeline live blocks take (fetch →
   * decode → pair resolution → dispatch → flush). GapReplayer's entry point:
   * replaying skipped ranges through the same path keeps every derived table in
   * step, and re-ingested swaps dedupe on the swaps PK (SwapIndexer feeds the
   * rollups only genuinely-new rows). Backfill dispatch concurrency — replay is
   * background work and must not crowd the live tail.
   */
  public async ingestRange(from: number, to: number): Promise<void> {
    await this.processRange(from, to, { backfill: true });
  }

  /**
   * Fetch, decode and dispatch all tracked logs in [from,to].
   * If the node rejects the range (too many results), split and retry.
   */
  private async processRange(from: number, to: number, opts: ProcessRangeOptions = {}): Promise<void> {
    let logs: Log[];
    try {
      logs = opts.prefetchedLogs
        ? await opts.prefetchedLogs
        : await this.client.getLogs({ fromBlock: from, toBlock: to, topics: [this.topics] });
    } catch (err) {
      if (from >= to) throw err;
      const mid = Math.floor((from + to) / 2);
      this.logger.debug("Splitting range after getLogs failure", { from, to, mid });
      // Sub-ranges must refetch: a prefetched promise belongs to the ORIGINAL
      // range and has already failed if we got here — passing it down would
      // just replay the rejection all the way to single-block ranges.
      const splitOpts: ProcessRangeOptions = { backfill: opts.backfill, source: opts.source };
      await this.processRange(from, mid, splitOpts);
      await this.processRange(mid + 1, to, splitOpts);
      return;
    }

    const source: BlockSource = opts.source ?? (opts.backfill ? "replay" : "live");
    if (logs.length === 0) {
      this.metrics?.recordBlocksProcessed?.(to - from + 1, source);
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

    const minBlock = events[0].block;
    const batchTs = events[events.length - 1].ts;

    // Pool-creating events first — PairCreated is independently verified,
    // and a v4 Initialize MUST land before any
    // same-window v4 Swap (v4 swaps resolve their pool cache/DB-only; there
    // is no lazy chain fallback for a PoolId).
    for (const event of events) {
      if (event.event === "PairCreated" || event.event === "Initialize") {
        await this.dispatcher.dispatch(event);
      }
    }

    // Batch-resolve unknown pools before dispatch (live + backfill) so a dense
    // Swap window doesn't serialize hundreds of eth_calls inside each handler.
    // Each pool's FIRST touching log rides along as its discovery context, so a
    // lazily-discovered launchpad pool keeps the tx that revealed it (launch
    // synthesis derives the deployer from that tx).
    const pairCtx = PairService.pairDiscoveryContextsFromEvents(events);
    await this.pairService.ensureMany(
      [...pairCtx.keys()],
      minBlock,
      batchTs,
      this.config.indexer.rpcMaxConcurrency,
      pairCtx,
    );

    const rest = events.filter((e) => e.event !== "PairCreated" && e.event !== "Initialize");
    const concurrency = opts.backfill
      ? this.config.indexer.backfillDispatchConcurrency
      : this.config.indexer.liveDispatchConcurrency;

    await mapWithConcurrency(rest, concurrency, (event) => this.dispatcher.dispatch(event));

    await this.dispatcher.flush();
    this.metrics?.recordBlocksProcessed?.(to - from + 1, source);
  }

  /** Sample the batch's block range endpoints and interpolate between them. */
  private async buildTimestampResolver(logs: Log[]): Promise<(block: number) => number> {
    const minBlock = logs[0].blockNumber;
    const maxBlock = logs[logs.length - 1].blockNumber;

    const tsMin = await this.client.getBlockTimestamp(minBlock);
    const tsMax = minBlock === maxBlock ? tsMin : await this.client.getBlockTimestamp(maxBlock);
    const slope = maxBlock > minBlock ? (tsMax - tsMin) / (maxBlock - minBlock) : 0;

    return (block: number) => Math.round(tsMin + slope * (block - minBlock));
  }

  private sleep(ms: number): Promise<void> {
    return this.background.sleep(ms);
  }
}
