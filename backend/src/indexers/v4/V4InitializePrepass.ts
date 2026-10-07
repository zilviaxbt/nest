import type {
  IAbiRegistry,
  IBackfillTracker,
  IChainClient,
  IIngestGapRepository,
  ILifecycle,
  ILogDecoder,
  ILogger,
  IMetaRepository,
  IngestGapRow,
} from "../../interfaces";
import { waitWhileDexLiveLagHigh } from "../../indexer/dexLivePriority";
import { BackgroundWork } from "../../lifecycle/BackgroundWork";
import { type InitializeBatchResult, getLogsSplit, registerInitializes, sleep } from "./initializeScan";
import type { V4PoolIndexer } from "./V4PoolIndexer";

/** Checkpoint key: one JSON value, so every checkpoint is a single atomic write. */
export const META_V4_INIT_PREPASS = "v4InitPrepassState";
/** Blocks per getLogs request — the V4InitializeBackfiller's chunk. */
const CHUNK = 50_000;
/** Lets the live tail and the boot-time backfills settle first. */
const START_DELAY_MS = 20_000;
/** Cadence of the re-check for new ledger rows after a full pass. */
const RECHECK_MS = 10 * 60_000;
/** Delay before re-trying a range that failed (below the attempt cap). */
const RETRY_MS = 60_000;
/**
 * Consecutive failures of one range before it is set aside as a hole and the
 * sweep moves on — a range the node can never serve must not wedge every
 * range below it.
 */
export const MAX_RANGE_ATTEMPTS = 5;
/** During a long pass, how often the ledger is re-read for newer rows. */
const TOP_REFRESH_MS = 2 * 60_000;
/** Pause after a chunk that registered pools (DB writes) / that only read. */
const CHUNK_PAUSE_MS = 500;
const READ_ONLY_CHUNK_PAUSE_MS = 100;
/** Pause between pool registrations (metadata ensure = eth_calls + writes). */
const EVENT_PAUSE_MS = 20;
/** Registrations between in-chunk gate checks: a dense chunk holds hundreds. */
const GATE_EVERY_EVENTS = 50;
const TRACKER_ID = "v4-init-prepass";

/**
 * Persisted progress. A block's Initializes, once registered, stay registered
 * (pairs rows are never deleted), so progress is a property of BLOCKS, not of
 * ledger rows — which the replayer re-keys and deletes under us. Every ledger
 * block at or below `doneThrough`, or inside `pass` [low, top], has been
 * scanned, except the blocks listed in `holes`.
 */
export interface V4InitPrepassState {
  v: 1;
  /** Highest block covered by a completed pass; -1 before the first one. */
  doneThrough: number;
  /**
   * Start (unix s) of the last completed pass. Rows created at or after it
   * that lie at or below `doneThrough` (an operator insert, never a live
   * skip-ahead, which always lands above the watermark) are scanned again.
   */
  lastPassStartedTs: number;
  /** Inclusive sub-ranges that kept failing; retried at the end of every pass. */
  holes: Array<[number, number]>;
  /** The newest-first sweep in flight: [low, top] is done, below `low` is owed. */
  pass: { top: number; low: number; startedTs: number } | null;
}

export interface V4InitPrepassSummary {
  /** Ledger ranges (or the owed parts of them) scanned to completion this run. */
  ranges: number;
  blocks: number;
  /** Registrable Initializes found. */
  initializes: number;
  /** Of those, pools that had no pair row and were registered. */
  registered: number;
  /** Holes still owed after the run. */
  holes: number;
  outcome: "idle" | "complete" | "stopped" | "retry";
}

export interface V4InitializePrepassOptions {
  /** V4_INIT_PREPASS_ENABLED. */
  readonly enabled: boolean;
  readonly recheckMs?: number;
  readonly retryMs?: number;
  readonly startDelayMs?: number;
  readonly chunkBlocks?: number;
  /** Sleep between DEX live-lag gate probes while the tail is behind. */
  readonly gatePollMs?: number;
  readonly chunkPauseMs?: number;
  readonly eventPauseMs?: number;
  readonly now?: () => number;
}

type ScanResult = { kind: "done" } | { kind: "stopped" } | { kind: "failed"; error: string };

/**
 * Registers the v4 pools whose `Initialize` sits inside a still-unreplayed
 * gap, without waiting for the replay.
 *
 * SwapIndexer resolves a v4 swap's pool cache/DB-only, so while a pool's
 * Initialize is in an `ingest_gaps` row every live swap on it is dropped — and
 * the replayer, when it finally registers the pool, never revisits those live
 * blocks (the 2026-10-02 audit measured 30% of a day's v4 swaps lost this
 * way). This walks every PENDING and PARKED row fetching ONLY PoolManager
 * Initialize logs (address = manager set, topic0 = Initialize) and feeds them
 * through the live path's V4PoolIndexer, skipping pools that already have a
 * row. The rows themselves are never touched: the replayer still owes every
 * other event in them.
 *
 * Order is newest first (descending blocks): the newest rows hold the pools
 * trading now. During a long pass the ledger is re-read every
 * TOP_REFRESH_MS and rows newer than the pass are swept before it continues.
 * After a full pass, re-checks every `recheckMs` and scans only rows above
 * `doneThrough` (plus the stragglers described on V4InitPrepassState).
 * Consults the DEX live-lag gate before every chunk and every
 * GATE_EVERY_EVENTS registrations inside one. Deliberately NOT behind the
 * ExplorerLagGate: its writes are pool registrations (a few per thousand
 * blocks), and holding them behind explorer catch-up keeps the swap drop
 * running for exactly as long as the explorer is behind.
 */
export class V4InitializePrepass implements ILifecycle {
  private readonly logger: ILogger;
  private readonly managers: string[];
  private readonly topic0: string | undefined;
  private readonly now: () => number;
  private readonly chunk: number;
  /**
   * Cancellation flag (GapReplayer pattern): starts true so runOnce() is a
   * self-contained pass; stop() abandons a pass mid-flight.
   */
  private running = true;
  private scheduled?: ReturnType<typeof setTimeout>;
  /** The pass in flight, for stop() to wait on. */
  private readonly background = new BackgroundWork();
  /** Consecutive failures per ledger row (keyed by its stable to_block). */
  private readonly attempts = new Map<number, number>();
  private readonly tsByBlock = new Map<number, number>();

  constructor(
    private readonly client: IChainClient,
    private readonly decoder: ILogDecoder,
    private readonly poolIndexer: V4PoolIndexer,
    private readonly gaps: Pick<IIngestGapRepository, "listAll">,
    private readonly meta: IMetaRepository,
    registry: IAbiRegistry,
    managers: string[],
    logger: ILogger,
    private readonly options: V4InitializePrepassOptions,
    private readonly tracker?: IBackfillTracker,
  ) {
    this.logger = logger.child("v4-init-prepass");
    this.managers = managers.map((m) => m.toLowerCase());
    this.topic0 = registry.topicsForEvents(["Initialize"])[0];
    this.now = options.now ?? Date.now;
    this.chunk = Math.max(1, options.chunkBlocks ?? CHUNK);
  }

  public async start(): Promise<void> {
    if (!this.options.enabled) {
      this.tracker?.skip(TRACKER_ID, "V4_INIT_PREPASS_ENABLED=false");
      this.logger.info("Disabled (V4_INIT_PREPASS_ENABLED=false)");
      return;
    }
    if (this.managers.length === 0 || !this.topic0) {
      this.tracker?.skip(TRACKER_ID, "No v4 PoolManagers / Initialize ABI");
      return;
    }
    this.running = true;
    this.background.reset();
    this.schedule(this.options.startDelayMs ?? START_DELAY_MS);
  }

  /** Resolves once the pass in flight has stopped at its next chunk and saved its progress. */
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
    this.scheduled = setTimeout(() => this.background.run(() => this.tick()), delayMs);
    this.scheduled.unref?.();
  }

  private async tick(): Promise<void> {
    let next = this.options.recheckMs ?? RECHECK_MS;
    try {
      const summary = await this.runOnce();
      if (summary.outcome === "retry") next = this.options.retryMs ?? RETRY_MS;
    } catch (err) {
      next = this.options.retryMs ?? RETRY_MS;
      this.background.logFailure(this.logger, "warn", "v4 Initialize prepass run failed; will retry", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    if (this.running) this.schedule(next);
  }

  /** One pass over whatever the ledger still owes. Public so tests can drive it. */
  public async runOnce(): Promise<V4InitPrepassSummary> {
    const summary: V4InitPrepassSummary = {
      ranges: 0,
      blocks: 0,
      initializes: 0,
      registered: 0,
      holes: 0,
      outcome: "idle",
    };
    if (!this.options.enabled || this.managers.length === 0 || !this.topic0) return summary;

    const startedAt = this.now();
    const nowTs = Math.floor(startedAt / 1000);
    const state = await this.loadState();
    const rows = await this.gaps.listAll();
    const resumed = state.pass !== null;
    if (!state.pass) {
      const newest = newestAbove(rows, state.doneThrough);
      const top = newest > state.doneThrough ? Math.min(await this.client.getBlockNumber(), newest) : -1;
      if (top > state.doneThrough) state.pass = { top, low: top + 1, startedTs: nowTs };
    }
    const doneThrough = state.doneThrough;
    const stragglers =
      state.lastPassStartedTs > 0
        ? rows.filter((r) => r.fromBlock <= doneThrough && r.createdTs >= state.lastPassStartedTs)
        : [];
    // Holes this run creates wait for the next run instead of failing twice in a row.
    const priorHoles = [...state.holes].sort((a, b) => b[1] - a[1]);
    summary.holes = state.holes.length;
    if (!state.pass && stragglers.length === 0 && priorHoles.length === 0) return summary;

    this.tracker?.start(TRACKER_ID, null, "Scanning gap rows for v4 Initializes");
    this.logger.info("v4 Initialize prepass starting", {
      rows: rows.length,
      pending: rows.filter((r) => r.status === "pending").length,
      parked: rows.filter((r) => r.status === "parked").length,
      pass: state.pass,
      resumed,
      doneThrough,
      stragglers: stragglers.length,
      holes: state.holes.length,
    });

    // 1. The newest-first sweep.
    const pass = state.pass;
    if (pass) {
      let lastRefresh = resumed ? Number.NEGATIVE_INFINITY : startedAt;
      // Checked between chunks too: one row (the 5M-block 09-25 freeze) can
      // hold the sweep for most of an hour.
      const refresh = async (): Promise<boolean> => {
        if (this.now() - lastRefresh < TOP_REFRESH_MS) return true;
        lastRefresh = this.now();
        return (await this.sweepNewerRows(state, summary)) !== "stopped";
      };
      const parts = owedParts(rows, doneThrough + 1, pass.top);
      for (const part of parts) {
        if (!(await refresh())) return this.finish(summary, "stopped", state);
        const hi = Math.min(part.hi, pass.low - 1);
        if (hi < part.lo) continue;
        const res = await this.scanRange(
          part.lo,
          hi,
          summary,
          async (low) => {
            pass.low = low;
            await this.saveState(state);
          },
          refresh,
        );
        if (res.kind === "stopped") return this.finish(summary, "stopped", state);
        if (res.kind === "failed") {
          const attempts = (this.attempts.get(part.key) ?? 0) + 1;
          if (attempts < MAX_RANGE_ATTEMPTS) {
            this.attempts.set(part.key, attempts);
            this.logger.warn("v4 Initialize prepass range failed; retrying shortly", {
              from: part.lo,
              to: hi,
              attempt: attempts,
              error: res.error,
            });
            return this.finish(summary, "retry", state);
          }
          this.attempts.delete(part.key);
          state.holes.push([part.lo, Math.min(hi, pass.low - 1)]);
          pass.low = part.lo;
          await this.saveState(state);
          this.logger.warn("v4 Initialize prepass range set aside after repeated failures; retried every pass", {
            from: part.lo,
            to: hi,
            attempts,
            error: res.error,
          });
          continue;
        }
        this.attempts.delete(part.key);
        summary.ranges += 1;
        this.reportProgress(summary, parts.length);
      }
    }

    // 2. Rows that appeared inside already-covered territory.
    for (const row of stragglers) {
      const hi = Math.min(row.toBlock, doneThrough);
      const res = await this.scanRange(row.fromBlock, hi, summary, async () => {});
      if (res.kind === "stopped") return this.finish(summary, "stopped", state);
      if (res.kind === "failed") {
        state.holes.push([row.fromBlock, hi]);
        await this.saveState(state);
        continue;
      }
      summary.ranges += 1;
    }

    // 3. Holes, newest first; each shrinks from the top as its chunks land.
    for (const hole of priorHoles) {
      const res = await this.scanRange(hole[0], hole[1], summary, async (low) => {
        hole[1] = low - 1;
        await this.saveState(state);
      });
      if (res.kind === "stopped") return this.finish(summary, "stopped", state);
      if (res.kind === "failed") {
        this.logger.warn("v4 Initialize prepass hole still failing", {
          from: hole[0],
          to: hole[1],
          error: res.error,
        });
        continue;
      }
      summary.ranges += 1;
    }

    // A run that only retried holes has already saved whatever it healed.
    if (state.pass || stragglers.length > 0) {
      if (state.pass) state.doneThrough = Math.max(state.doneThrough, state.pass.top);
      state.lastPassStartedTs = state.pass?.startedTs ?? nowTs;
      state.pass = null;
      await this.saveState(state);
    }
    return this.finish(summary, "complete", state, this.now() - startedAt);
  }

  /**
   * Sweep rows newer than the pass's top, then raise the top over them —
   * [low, newTop] is then contiguous and fully scanned. Progress inside this
   * sweep is not persisted: a stop leaves the top where it was and those
   * (small, fresh) rows are simply scanned again.
   */
  private async sweepNewerRows(
    state: V4InitPrepassState,
    summary: V4InitPrepassSummary,
  ): Promise<"raised" | "unchanged" | "stopped"> {
    const pass = state.pass;
    if (!pass) return "unchanged";
    const rows = await this.gaps.listAll();
    const newest = newestAbove(rows, pass.top);
    if (newest <= pass.top) return "unchanged";
    const newTop = Math.min(await this.client.getBlockNumber(), newest);
    if (newTop <= pass.top) return "unchanged";
    for (const part of owedParts(rows, pass.top + 1, newTop)) {
      const res = await this.scanRange(part.lo, part.hi, summary, async () => {});
      if (res.kind === "stopped") return "stopped";
      if (res.kind === "failed") return "unchanged";
      summary.ranges += 1;
    }
    pass.top = newTop;
    await this.saveState(state);
    return "raised";
  }

  /**
   * Scan [lo, hi] in descending chunks, reporting the lowest fully scanned
   * block after each one. Never reports a block it did not finish.
   * `between` runs after each finished chunk; false means stopped.
   */
  private async scanRange(
    lo: number,
    hi: number,
    summary: V4InitPrepassSummary,
    onProgress: (low: number) => Promise<void>,
    between?: () => Promise<boolean>,
  ): Promise<ScanResult> {
    let top = hi;
    while (top >= lo) {
      if (!(await this.gate())) return { kind: "stopped" };
      const from = Math.max(lo, top - this.chunk + 1);
      let batch: InitializeBatchResult;
      try {
        const logs = await getLogsSplit(
          this.client,
          { address: this.managers, topics: [this.topic0 as string] },
          from,
          top,
          { mode: "throw" },
        );
        logs.sort((a, b) => b.blockNumber - a.blockNumber || b.index - a.index);
        batch = await registerInitializes(
          logs,
          { client: this.client, decoder: this.decoder, poolIndexer: this.poolIndexer },
          {
            isRunning: () => this.running,
            eventPauseMs: this.options.eventPauseMs ?? EVENT_PAUSE_MS,
            tsByBlock: this.tsByBlock,
            gate: () => this.gate(),
            gateEvery: GATE_EVERY_EVENTS,
          },
        );
      } catch (err) {
        return { kind: "failed", error: err instanceof Error ? err.message : String(err) };
      }
      summary.initializes += batch.seen;
      summary.registered += batch.registered;
      if (batch.stoppedAtBlock !== undefined) {
        // Descending order: every log above the stop block was handled.
        if (batch.stoppedAtBlock < top) await onProgress(batch.stoppedAtBlock + 1);
        return { kind: "stopped" };
      }
      summary.blocks += top - from + 1;
      await onProgress(from);
      top = from - 1;
      const pause =
        batch.registered > 0
          ? (this.options.chunkPauseMs ?? CHUNK_PAUSE_MS)
          : Math.min(this.options.chunkPauseMs ?? CHUNK_PAUSE_MS, READ_ONLY_CHUNK_PAUSE_MS);
      if (pause > 0) await sleep(pause);
      if (top >= lo && between && !(await between())) return { kind: "stopped" };
    }
    return { kind: "done" };
  }

  private gate(): Promise<boolean> {
    if (!this.running) return Promise.resolve(false);
    return waitWhileDexLiveLagHigh(
      () => this.running,
      this.client,
      this.meta,
      this.logger,
      this.options.gatePollMs ?? 2_000,
      "v4 Initialize prepass",
      (ms) => this.background.sleep(ms),
    );
  }

  private reportProgress(summary: V4InitPrepassSummary, total: number): void {
    this.tracker?.update(TRACKER_ID, {
      current: summary.ranges,
      total,
      detail:
        `${summary.ranges.toLocaleString("en-US")} ranges · ` +
        `${summary.initializes.toLocaleString("en-US")} Initializes · ` +
        `${summary.registered.toLocaleString("en-US")} new pools`,
    });
  }

  private finish(
    summary: V4InitPrepassSummary,
    outcome: V4InitPrepassSummary["outcome"],
    state: V4InitPrepassState,
    durationMs?: number,
  ): V4InitPrepassSummary {
    summary.outcome = outcome;
    summary.holes = state.holes.length;
    if (outcome === "complete") {
      this.logger.info("v4 Initialize prepass complete", {
        ranges: summary.ranges,
        blocks: summary.blocks,
        initializes: summary.initializes,
        registered: summary.registered,
        holes: summary.holes,
        doneThrough: state.doneThrough,
        durationMs,
      });
      this.tracker?.complete(
        TRACKER_ID,
        `${summary.registered.toLocaleString("en-US")} new pools from ` +
          `${summary.initializes.toLocaleString("en-US")} Initializes in ` +
          `${summary.ranges.toLocaleString("en-US")} ranges` +
          (summary.holes > 0 ? ` · ${summary.holes} held for retry` : ""),
      );
    } else if (outcome !== "idle") {
      this.logger.info("v4 Initialize prepass interrupted; resumes from checkpoint", {
        outcome,
        ranges: summary.ranges,
        initializes: summary.initializes,
        registered: summary.registered,
      });
    }
    return summary;
  }

  private async loadState(): Promise<V4InitPrepassState> {
    const empty: V4InitPrepassState = { v: 1, doneThrough: -1, lastPassStartedTs: 0, holes: [], pass: null };
    const raw = await this.meta.get(META_V4_INIT_PREPASS);
    if (!raw) return empty;
    try {
      const s = JSON.parse(raw) as Partial<V4InitPrepassState>;
      if (s.v !== 1 || typeof s.doneThrough !== "number") throw new Error("unrecognised shape");
      return {
        v: 1,
        doneThrough: s.doneThrough,
        lastPassStartedTs: typeof s.lastPassStartedTs === "number" ? s.lastPassStartedTs : 0,
        holes: Array.isArray(s.holes) ? s.holes.filter(isRange) : [],
        pass:
          s.pass && typeof s.pass.top === "number" && typeof s.pass.low === "number"
            ? { top: s.pass.top, low: s.pass.low, startedTs: Number(s.pass.startedTs) || 0 }
            : null,
      };
    } catch (err) {
      // A checkpoint we cannot read restarts from nothing: re-scanning is
      // idempotent (known pools are skipped), losing a hole is not.
      this.logger.warn("v4 Initialize prepass checkpoint unreadable; starting over", {
        error: err instanceof Error ? err.message : String(err),
      });
      return empty;
    }
  }

  private async saveState(state: V4InitPrepassState): Promise<void> {
    state.holes = state.holes.filter(([lo, hi]) => hi >= lo);
    await this.meta.set(META_V4_INIT_PREPASS, JSON.stringify(state));
  }
}

/** Highest to_block above `floor`, or -1 when no row reaches above it. */
function newestAbove(rows: readonly IngestGapRow[], floor: number): number {
  let top = -1;
  for (const r of rows) if (r.toBlock > floor && r.toBlock > top) top = r.toBlock;
  return top;
}

/** Each row's part inside [lo, hi], newest first, keyed by its stable to_block. */
function owedParts(
  rows: readonly IngestGapRow[],
  lo: number,
  hi: number,
): Array<{ lo: number; hi: number; key: number }> {
  return rows
    .map((r) => ({ lo: Math.max(r.fromBlock, lo), hi: Math.min(r.toBlock, hi), key: r.toBlock }))
    .filter((p) => p.hi >= p.lo)
    .sort((a, b) => b.hi - a.hi || b.lo - a.lo);
}

function isRange(v: unknown): v is [number, number] {
  return Array.isArray(v) && v.length === 2 && typeof v[0] === "number" && typeof v[1] === "number";
}
