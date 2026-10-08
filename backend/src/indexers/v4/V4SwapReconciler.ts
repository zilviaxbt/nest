import type {
  IBackfillTracker,
  IChainClient,
  IIngestGapRepository,
  ILifecycle,
  ILogDecoder,
  ILogger,
  IMetaRepository,
  ISwapArchiveRepository,
} from "../../interfaces";
import { V4_SWAP_TOPIC } from "../../indexer/abis/uniswapV4PoolManager";
import {
  META_DEX_BACKFILL_FLOOR,
  META_DEX_LAST_BLOCK,
  waitWhileDexLiveLagHigh,
} from "../../indexer/dexLivePriority";
import type { IExplorerLagGate } from "../../indexer/explorerLagGate";
import { BackgroundWork } from "../../lifecycle/BackgroundWork";
import type { HistoricalValuation, IHistoricalNativeUsd } from "../../pricing";
import type { PairService } from "../../services";
import type { DecodedEvent, Log, V4SwapReconcileConfig } from "../../types";
import { v4SyntheticAddress } from "./v4Identity";

/** dex_meta key holding the whole checkpoint (cursor, mode, pass id, ledgers). */
export const META_V4_SWAP_RECONCILE = "v4SwapReconcileState";
/** Backfill-tracker task id (ops dashboard campaign list). */
export const V4_SWAP_RECONCILE_TASK = "v4-swap-reconcile";
/**
 * The window's top stays this far below the DEX live watermark, so a sweep
 * never reads blocks the live tail is still committing.
 */
export const RECONCILE_HIGH_MARGIN_BLOCKS = 2_000;
/**
 * The window's bottom stays this far above the swap-retention cutoff. This is
 * a cost bound, not the dedupe: "already rolled up" is read from the never-
 * pruned swap_archive (a pruned swap is still there, under any retention
 * history), while a refill below the cutoff would write a hot `swaps` row the
 * pruner deletes on its next pass.
 */
export const RECONCILE_RETENTION_SAFETY_HOURS = 6;
/** Pool-filtered refill chunks span this many unfiltered chunks (topic-filtered logs are sparse). */
export const REFILL_SPAN_FACTOR = 50;
/** PoolIds per refill group: one topic1 OR-list per getLogs. */
export const REFILL_GROUP_POOLS = 32;
/** Cap on the late-pool ledger; past it new unknown pools are counted, not tracked. */
export const MAX_DIRTY_POOLS = 20_000;

const V4_ABI = "UniswapV4PoolManager";
const START_DELAY_MS = 90_000;
const RETRY_DELAY_MS = 60_000;
/** The retention low bound is re-derived (binary search) at most this often. */
const LOW_BOUND_TTL_MS = 60 * 60_000;
/** Checkpoint cadence. A crash repeats at most this much READ work — every write is PK-deduped. */
const PERSIST_EVERY_MS = 5 * 60_000;
const PERSIST_EVERY_CHUNKS = 100;
/**
 * Events per SwapIndexer flush (one transaction each). Both lag gates are
 * re-checked before every flush after a chunk's first: a refill chunk of a
 * hot pool holds tens of thousands of swaps (GapReplayer gates every 250
 * blocks for the same reason).
 */
const DISPATCH_FLUSH_EVERY = 1_000;
/**
 * Timestamp interpolation anchors: one getBlockTimestamp pair per cluster of
 * events spanning at most this many blocks — the same order of precision as
 * the live tail's 100-block windows (LogPoller.buildTimestampResolver).
 */
const TS_WINDOW_BLOCKS = 200;
/** Slack around a refill chunk's ts bounds; stored ts are interpolated, not exact. */
const TS_SLACK_SEC = 600;
const DIRTY_OVERFLOW_LOG_MS = 10 * 60_000;

type Range = [number, number];

export interface ReconcileTotals {
  chunks: number;
  nodeSwaps: number;
  present: number;
  refilled: number;
  skippedUnknown: number;
  belowRetention: number;
  /** Refilled with no trustworthy historical native/USD rate: written unpriced in USD. */
  refilledUnpriced: number;
}

/** Persisted checkpoint (JSON in dex_meta). */
export interface ReconcileState {
  v: 1;
  /** Manager-set identity; a different set restarts from a fresh state. */
  managers: string;
  passId: number;
  mode: "full" | "trailing";
  /** Every block in [coveredFrom, frontier) has been checked or recorded in `deferred` / `dirty`. */
  frontier: number | null;
  /**
   * Coverage floor: nothing below it is vouched for. It follows the window's
   * low upward (what falls below the window is trimmed, never tracked), and
   * when a later window reaches below it — SWAP_RETENTION_HOURS raised or set
   * to 0, or the history floor lowered — the exposed band is queued in
   * `deferred`. Null only before the first pass; absent in a checkpoint
   * written before it existed (treated as the frontier: re-check everything).
   */
  coveredFrom: number | null;
  /** Top of the first full sweep (fixed when it starts). */
  fullTarget: number | null;
  /** Window ranges skipped because ingest_gaps owed them; swept once drained. */
  deferred: Range[];
  /** poolId → [lowest, highest] block of a swap skipped because the pool was unknown. */
  dirty: Record<string, Range>;
  /** In-flight late-pool refill (resumes after a restart). */
  refill: { ids: string[]; from: number; to: number; cursor: number } | null;
  totals: ReconcileTotals;
}

export type ReconcileOutcome = "busy" | "no-window" | "stopped" | "full-done" | "trailing-done";

/** What the reconciler feeds: SwapIndexer's own entry points. */
export interface IV4SwapSink {
  handleEvent(event: DecodedEvent, at?: HistoricalValuation): Promise<void>;
  flush(): Promise<void>;
  unknownV4PoolDrops?(): number;
}

export interface V4SwapReconcilerSettings extends V4SwapReconcileConfig {
  readonly swapRetentionHours: number;
  /** History depth used as the low bound when retention is off (no pruning). */
  readonly backfillBlocks: number;
  /** Gate re-check cadence while paused. */
  readonly pollIntervalMs: number;
}

export interface V4SwapReconcilerDeps {
  readonly client: IChainClient;
  readonly decoder: ILogDecoder;
  readonly sink: IV4SwapSink;
  /** The dedupe source (see ISwapArchiveRepository.keysInBlockRange). */
  readonly archive: Pick<ISwapArchiveRepository, "keysInBlockRange">;
  /** Values each refill at its own trade time, never at refill time. */
  readonly rates: IHistoricalNativeUsd;
  /**
   * Batched pool existence by synthetic address, the same resolution
   * SwapIndexer.handleEvent applies (cache first; never fills the hot cache).
   */
  readonly pairs: Pick<PairService, "knownAmong">;
  /** Read-only: every row, pending AND parked; this job never writes the ledger. */
  readonly gaps: Pick<IIngestGapRepository, "listAll">;
  readonly meta: IMetaRepository;
  readonly managers: readonly string[];
  readonly settings: V4SwapReconcilerSettings;
  readonly logger: ILogger;
  readonly tracker?: IBackfillTracker;
  /** Cross-pipeline gate, consulted before the DEX gate exactly as GapReplayer does. */
  readonly explorerGate?: IExplorerLagGate;
  readonly now?: () => number;
}

interface Window {
  low: number;
  high: number;
}

/**
 * Reconciles the node's v4 Swap logs against swap_archive and refills every
 * swap that was never rolled up while its pool is now registered.
 *
 * Why it exists: SwapIndexer resolves a v4 pool cache/DB-only, so a Swap whose
 * pool's Initialize has not been ingested yet is dropped while the window's
 * watermark moves on. Whenever an Initialize sits in a skipped (ingest_gaps)
 * range, every live swap on that pool is lost, and registering the pool later
 * never revisits those blocks.
 *
 * Coverage, per window block in [low, high]:
 *  - FRONTIER: every block is checked once, ascending. Missing swaps of known
 *    pools are dispatched; swaps of unknown pools are recorded in the `dirty`
 *    ledger (pool → block span); blocks the gap ledger still owes are recorded
 *    in `deferred` and left to GapReplayer.
 *  - DEFERRED: once GapReplayer has drained a deferred range it is checked
 *    like a frontier block (replay drops the swaps of pools it cannot resolve
 *    either).
 *  - DIRTY: each pass looks the ledger's pools up in `pairs`; pools that are
 *    now registered get a pool-filtered refill over their recorded span.
 *  - DOWNWARD: the window's low is not fixed. Whatever falls below it is
 *    trimmed from the checkpoint and the coverage floor (`coveredFrom`) rises
 *    with it, so when a later window reaches lower again (retention raised,
 *    0, or the history floor lowered) the exposed band is queued in
 *    `deferred` and checked like a drained gap range (in the first trailing
 *    pass when a full sweep is still running). A band that left the window
 *    under a shorter retention is re-checked in full — reads for what the
 *    archive already holds, refills for what is missing — so the checkpoint
 *    never grows with history.
 * Mode "full" is the first frontier walk from the retention-safe low bound;
 * mode "trailing" then advances the frontier, drains deferred ranges and
 * refills late pools every `intervalMs`.
 *
 * Writes go ONLY through SwapIndexer.handleEvent + flush, in (block, logIndex)
 * order, so swaps, candles, pair_hourly, trader stats, trader_pnl and
 * swap_archive are written the way live ingestion writes them, except the
 * valuation: it uses the native/USD rate and pool state at the trade
 * (IHistoricalNativeUsd + the event's own post-swap state), never the current
 * ones. Gated like GapReplayer (explorer gate, then the DEX live-lag gate)
 * before every chunk and before every flush within one.
 */
export class V4SwapReconciler implements ILifecycle {
  private readonly logger: ILogger;
  private readonly managers: string[];
  private readonly managerSet: Set<string>;
  private readonly now: () => number;
  private running = false;
  private busy = false;
  private timer?: ReturnType<typeof setTimeout>;
  /** The pass in flight, for stop() to wait on. */
  private readonly background = new BackgroundWork();
  private state?: ReconcileState;
  private lowCache?: { at: number; cutoffTs: number | null; block: number };
  private lastPersistAt = 0;
  private chunksSincePersist = 0;
  private dirtyOverflow = 0;
  private dirtyOverflowLoggedAt = 0;
  private pass: ReconcileTotals = zeroTotals();

  constructor(private readonly deps: V4SwapReconcilerDeps) {
    this.logger = deps.logger.child("v4-swap-reconcile");
    this.managers = [...new Set(deps.managers.map((m) => m.toLowerCase()))].sort();
    this.managerSet = new Set(this.managers);
    this.now = deps.now ?? Date.now;
  }

  public async start(): Promise<void> {
    if (!this.deps.settings.enabled) {
      this.deps.tracker?.skip(V4_SWAP_RECONCILE_TASK, "V4_SWAP_RECONCILE_ENABLED=0");
      this.logger.info("disabled (V4_SWAP_RECONCILE_ENABLED=0)");
      return;
    }
    if (this.managers.length === 0) {
      this.deps.tracker?.skip(V4_SWAP_RECONCILE_TASK, "No v4 PoolManagers configured");
      return;
    }
    this.running = true;
    this.background.reset();
    this.schedule(START_DELAY_MS);
  }

  /** Resolves once the pass in flight has stopped at its next chunk and saved its checkpoint. */
  public async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    await this.background.settle();
  }

  /** In-memory picture for logs/ops; never touches the DB or the chain. */
  public status(): {
    mode: ReconcileState["mode"] | null;
    passId: number;
    frontier: number | null;
    coveredFrom: number | null;
    deferredBlocks: number;
    dirtyPools: number;
    refilling: number;
    totals: ReconcileTotals;
    unknownDropsSinceBoot: number | null;
  } {
    const s = this.state;
    return {
      mode: s?.mode ?? null,
      passId: s?.passId ?? 0,
      frontier: s?.frontier ?? null,
      coveredFrom: s?.coveredFrom ?? null,
      deferredBlocks: s ? deferredBlocks(s) : 0,
      dirtyPools: s ? Object.keys(s.dirty).length : 0,
      refilling: s?.refill?.ids.length ?? 0,
      totals: { ...(s?.totals ?? zeroTotals()) },
      unknownDropsSinceBoot: this.deps.sink.unknownV4PoolDrops?.() ?? null,
    };
  }

  private schedule(delayMs: number): void {
    this.timer = setTimeout(() => this.background.run(() => this.tick()), delayMs);
    this.timer.unref?.();
  }

  private async tick(): Promise<void> {
    let delay = this.deps.settings.intervalMs;
    try {
      const outcome = await this.runOnce();
      if (outcome === "no-window") delay = RETRY_DELAY_MS;
    } catch (err) {
      delay = RETRY_DELAY_MS;
      this.background.logFailure(this.logger, "warn", "v4 swap reconcile pass failed; resumes from the last checkpoint", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    if (this.running) this.schedule(delay);
  }

  /**
   * One pass. Public so tests drive it directly; `running` must be true
   * (start() sets it). Never runs concurrently with itself.
   */
  public async runOnce(): Promise<ReconcileOutcome> {
    if (this.busy) return "busy";
    this.busy = true;
    try {
      return await this.passInner();
    } finally {
      this.busy = false;
    }
  }

  /** Test seam: arm the cancellation flag without scheduling a timer. */
  public arm(): void {
    this.running = true;
  }

  private async passInner(): Promise<ReconcileOutcome> {
    const st = await this.loadState();
    const win = await this.computeWindow();
    if (!win) return "no-window";

    st.passId += 1;
    this.pass = zeroTotals();
    this.lastPersistAt = this.now();
    this.chunksSincePersist = 0;
    this.clampToWindow(st, win);

    // One snapshot per pass. New gaps are only ever recorded above the live
    // watermark (above `high`); a row drained during the pass only makes this
    // snapshot over-exclude, which defers the range to a later pass.
    const owed = mergeRanges(
      (await this.deps.gaps.listAll())
        .filter((g) => g.toBlock >= win.low && g.fromBlock <= win.high)
        .map((g): Range => [g.fromBlock, g.toBlock]),
    );

    if (st.mode === "full") {
      if (st.fullTarget === null) {
        st.fullTarget = win.high;
        this.deps.tracker?.start(
          V4_SWAP_RECONCILE_TASK,
          win.high - win.low + 1,
          `Full sweep ${win.low.toLocaleString("en-US")}–${win.high.toLocaleString("en-US")}`,
        );
        this.logger.info("v4 swap reconcile: full sweep starting", {
          from: st.frontier,
          to: st.fullTarget,
          owedRanges: owed.length,
        });
      }
      const ok = await this.frontierSweep(st, st.fullTarget, owed, win);
      if (!ok) {
        await this.persist(st, win);
        return "stopped";
      }
      st.mode = "trailing";
      st.fullTarget = null;
      await this.persist(st, win);
      this.logger.info("v4 swap reconcile: full sweep complete", this.summary(st));
      this.deps.tracker?.complete(V4_SWAP_RECONCILE_TASK, this.detail(st));
      return "full-done";
    }

    let ok = await this.frontierSweep(st, win.high, owed, win);
    if (ok) ok = await this.deferredSweep(st, owed, win);
    if (ok) ok = await this.dirtyRefill(st, owed, win);
    if (ok && this.deps.settings.trailingBlocks > 0 && st.frontier !== null) {
      const from = Math.max(win.low, st.frontier - this.deps.settings.trailingBlocks);
      ok = await this.sweep(st, win, owed, {
        from,
        to: st.frontier - 1,
        span: this.chunkBlocks(),
        onChunk: () => {},
      });
    }
    await this.persist(st, win);
    if (!ok) return "stopped";
    this.logger.info("v4 swap reconcile: trailing pass complete", this.summary(st));
    this.deps.tracker?.complete(V4_SWAP_RECONCILE_TASK, this.detail(st));
    return "trailing-done";
  }

  private chunkBlocks(): number {
    return Math.max(1, this.deps.settings.chunkBlocks);
  }

  private frontierSweep(st: ReconcileState, to: number, owed: Range[], win: Window): Promise<boolean> {
    const from = st.frontier ?? win.low;
    return this.sweep(st, win, owed, {
      from,
      to,
      span: this.chunkBlocks(),
      onChunk: (_from, chunkTo, excluded) => {
        st.frontier = chunkTo + 1;
        if (excluded.length > 0) st.deferred = mergeRanges([...st.deferred, ...excluded]);
      },
    });
  }

  private async deferredSweep(st: ReconcileState, owed: Range[], win: Window): Promise<boolean> {
    const free: Range[] = [];
    for (const r of st.deferred) free.push(...subtractRanges(r, owed));
    for (const [from, to] of free) {
      const ok = await this.sweep(st, win, owed, {
        from,
        to,
        span: this.chunkBlocks(),
        onChunk: (chunkFrom, chunkTo) => {
          st.deferred = removeRange(st.deferred, [chunkFrom, chunkTo]);
        },
      });
      if (!ok) return false;
    }
    return true;
  }

  private async dirtyRefill(st: ReconcileState, owed: Range[], win: Window): Promise<boolean> {
    if (st.refill && !(await this.runRefill(st, owed, win))) return false;

    const ids = Object.keys(st.dirty);
    if (ids.length === 0) return true;
    const known = await this.knownPools(ids);
    if (known.size === 0) return true;

    const ready = [...known].sort((a, b) => st.dirty[a][0] - st.dirty[b][0]);
    for (let i = 0; i < ready.length; i += REFILL_GROUP_POOLS) {
      const group = ready.slice(i, i + REFILL_GROUP_POOLS);
      const from = Math.max(win.low, Math.min(...group.map((id) => st.dirty[id][0])));
      const to = Math.min(win.high, Math.max(...group.map((id) => st.dirty[id][1])));
      if (from > to) {
        for (const id of group) delete st.dirty[id];
        continue;
      }
      st.refill = { ids: group, from, to, cursor: from };
      if (!(await this.runRefill(st, owed, win))) return false;
    }
    return true;
  }

  private async runRefill(st: ReconcileState, owed: Range[], win: Window): Promise<boolean> {
    const job = st.refill;
    if (!job) return true;
    const ok = await this.sweep(st, win, owed, {
      from: Math.max(job.cursor, win.low),
      to: Math.min(job.to, win.high),
      span: this.chunkBlocks() * REFILL_SPAN_FACTOR,
      pools: job.ids,
      onChunk: (_from, chunkTo) => {
        job.cursor = chunkTo + 1;
      },
    });
    if (!ok) return false;
    for (const id of job.ids) delete st.dirty[id];
    this.logger.info("v4 swap reconcile: late-registered pools refilled", {
      pools: job.ids.length,
      from: job.from,
      to: job.to,
    });
    st.refill = null;
    await this.persist(st, win);
    return true;
  }

  /**
   * Walk [from, to] in chunks. `onChunk` runs only after a chunk is fully
   * dispatched AND flushed — progress never moves past work that did not
   * happen (the V4InitializeBackfiller mid-chunk-stop defect).
   */
  private async sweep(
    st: ReconcileState,
    win: Window,
    owed: Range[],
    args: {
      from: number;
      to: number;
      span: number;
      pools?: string[];
      onChunk: (chunkFrom: number, chunkTo: number, excluded: Range[]) => void;
    },
  ): Promise<boolean> {
    let cursor = args.from;
    while (cursor <= args.to) {
      if (!this.running) return false;
      if (!(await this.gate())) return false;

      // Re-read every chunk: the retention cutoff keeps moving during a
      // multi-hour sweep, and blocks below it are never dispatched.
      const low = await this.lowBound(win.high);
      if (low === null) return false;
      // Blocks below the bound are skipped from here on, so the floor stops
      // vouching for them (a later, longer retention re-queues them).
      st.coveredFrom = Math.max(st.coveredFrom ?? low, low);
      const a = Math.max(cursor, low);
      if (a > args.to) {
        args.onChunk(cursor, args.to, []);
        return true;
      }
      const b = Math.min(args.to, a + args.span - 1);
      const parts = subtractRanges([a, b], owed);
      if (parts.length > 0 && !(await this.reconcileChunk(st, parts, args.pools))) return false;
      this.count(st, "chunks", 1);
      args.onChunk(cursor, b, intersectRanges([a, b], owed));
      cursor = b + 1;
      await this.maybePersist(st, win);
    }
    return true;
  }

  /** One chunk: node logs → minus stored → known pools only → SwapIndexer. */
  private async reconcileChunk(st: ReconcileState, parts: Range[], pools?: string[]): Promise<boolean> {
    const hullFrom = parts[0][0];
    const hullTo = parts[parts.length - 1][1];
    const poolSet = pools ? new Set(pools) : undefined;
    const logs = await this.fetchLogs(hullFrom, hullTo, pools ? [V4_SWAP_TOPIC, pools] : [V4_SWAP_TOPIC]);

    const candidates: Log[] = [];
    const seen = new Set<string>();
    for (const log of logs) {
      if (log.removed) continue;
      if (!this.managerSet.has(String(log.address).toLowerCase())) continue;
      if (String(log.topics[0] ?? "").toLowerCase() !== V4_SWAP_TOPIC) continue;
      // The node's answer is untrusted for its range: a log outside the parts
      // asked for (below the retention bound, or inside an owed gap) is never
      // dispatched.
      if (!inRanges(parts, log.blockNumber)) continue;
      if (poolSet && !poolSet.has(String(log.topics[1] ?? "").toLowerCase())) continue;
      const id = `${log.blockNumber}-${log.index}`;
      if (seen.has(id)) continue;
      seen.add(id);
      candidates.push(log);
    }
    if (candidates.length === 0) return true;
    this.count(st, "nodeSwaps", candidates.length);

    let filter: { pairs: string[]; fromTs: number; toTs: number } | undefined;
    if (pools) {
      const fromTs = await this.deps.client.getBlockTimestamp(hullFrom);
      const toTs = await this.deps.client.getBlockTimestamp(hullTo);
      filter = {
        pairs: [...new Set(pools.map((id) => v4SyntheticAddress(id)))],
        fromTs: fromTs - TS_SLACK_SEC,
        toTs: toTs + TS_SLACK_SEC,
      };
    }
    const rolledUp = new Set(await this.deps.archive.keysInBlockRange(hullFrom, hullTo, filter));
    const missing = candidates.filter((l) => !rolledUp.has(`${l.blockNumber}-${l.index}`));
    this.count(st, "present", candidates.length - missing.length);
    if (missing.length === 0) return true;

    const decoded: Array<{ event: DecodedEvent; poolId: string }> = [];
    for (const log of missing) {
      const event = this.deps.decoder.decode(log);
      if (!event || event.abi !== V4_ABI || event.event !== "Swap") continue;
      const poolId = String(event.args.id ?? "").toLowerCase();
      if (poolId.length !== 66) continue;
      decoded.push({ event, poolId });
    }
    if (decoded.length === 0) return true;

    const known = await this.knownPools(decoded.map((d) => d.poolId));
    const dispatchable: DecodedEvent[] = [];
    let dirtySize: { n: number } | undefined;
    for (const d of decoded) {
      if (known.has(d.poolId)) dispatchable.push(d.event);
      else {
        this.count(st, "skippedUnknown", 1);
        dirtySize ??= { n: Object.keys(st.dirty).length };
        this.noteDirty(st, d.poolId, d.event.block, dirtySize);
      }
    }
    if (dispatchable.length === 0) return true;

    const tsByBlock = await this.interpolateTimestamps(dispatchable.map((e) => e.block));
    const cutoff = this.retentionCutoffTs();
    const ready: DecodedEvent[] = [];
    for (const e of dispatchable) {
      const ts = tsByBlock.get(e.block) ?? 0;
      if (cutoff !== null && ts < cutoff) {
        this.count(st, "belowRetention", 1);
        // Skipped, not checked: the floor must not vouch for this block. The
        // live cutoff only rises, so a later window with the same retention
        // starts above it anyway; only a longer one re-queues it.
        st.coveredFrom = Math.max(st.coveredFrom ?? 0, e.block + 1);
        continue;
      }
      ready.push({ ...e, ts });
    }
    if (ready.length === 0) return true;
    ready.sort((x, y) => x.block - y.block || x.logIndex - y.logIndex);
    const rates = await this.deps.rates.ratesAt(ready.map((e) => e.ts));

    for (let i = 0; i < ready.length; i += DISPATCH_FLUSH_EVERY) {
      if (i > 0 && !(await this.gate())) return false;
      const end = Math.min(ready.length, i + DISPATCH_FLUSH_EVERY);
      let unpriced = 0;
      for (let k = i; k < end; k++) {
        if (!this.running) return false;
        const ethUsd = rates.get(ready[k].ts) ?? null;
        if (ethUsd === null) unpriced++;
        await this.deps.sink.handleEvent(ready[k], { ethUsd });
      }
      await this.deps.sink.flush();
      this.count(st, "refilled", end - i);
      this.count(st, "refilledUnpriced", unpriced);
    }
    return true;
  }

  /**
   * PoolIds (of `ids`) whose synthetic pair address has a pairs row: exactly
   * the pools SwapIndexer.handleEvent will accept (it resolves by that
   * address alone), so a dispatched refill is never dropped there.
   */
  private async knownPools(ids: string[]): Promise<Set<string>> {
    const known = await this.deps.pairs.knownAmong(ids.map((id) => v4SyntheticAddress(id)));
    return new Set(ids.filter((id) => known.has(v4SyntheticAddress(id))));
  }

  /** `size` is the ledger's entry count, kept by the caller so a hot chunk never re-counts it. */
  private noteDirty(st: ReconcileState, poolId: string, block: number, size: { n: number }): void {
    const prev = st.dirty[poolId];
    if (prev) {
      st.dirty[poolId] = [Math.min(prev[0], block), Math.max(prev[1], block)];
      return;
    }
    if (size.n >= MAX_DIRTY_POOLS) {
      this.dirtyOverflow += 1;
      const now = this.now();
      if (now - this.dirtyOverflowLoggedAt >= DIRTY_OVERFLOW_LOG_MS) {
        this.dirtyOverflowLoggedAt = now;
        this.logger.error("v4 swap reconcile: late-pool ledger FULL — these pools will not be refilled", {
          cap: MAX_DIRTY_POOLS,
          untrackedSightings: this.dirtyOverflow,
        });
      }
      return;
    }
    st.dirty[poolId] = [block, block];
    size.n += 1;
  }

  /** Address+topic-filtered getLogs, bisected on rejection. A single block that fails throws — never skipped. */
  private async fetchLogs(from: number, to: number, topics: Array<string | string[]>): Promise<Log[]> {
    try {
      return await this.deps.client.getLogs({ fromBlock: from, toBlock: to, address: this.managers, topics });
    } catch (err) {
      if (from >= to) throw err;
      const mid = Math.floor((from + to) / 2);
      return [...(await this.fetchLogs(from, mid, topics)), ...(await this.fetchLogs(mid + 1, to, topics))];
    }
  }

  /** Linear interpolation between per-cluster anchor blocks (LogPoller's resolver, finer-grained). */
  private async interpolateTimestamps(blocks: number[]): Promise<Map<number, number>> {
    const sorted = [...new Set(blocks)].sort((a, b) => a - b);
    const out = new Map<number, number>();
    let i = 0;
    while (i < sorted.length) {
      const start = sorted[i];
      let j = i;
      while (j + 1 < sorted.length && sorted[j + 1] - start < TS_WINDOW_BLOCKS) j++;
      const end = sorted[j];
      const t0 = await this.deps.client.getBlockTimestamp(start);
      const t1 = end === start ? t0 : await this.deps.client.getBlockTimestamp(end);
      const slope = end > start ? (t1 - t0) / (end - start) : 0;
      for (let k = i; k <= j; k++) out.set(sorted[k], Math.round(t0 + slope * (sorted[k] - start)));
      i = j + 1;
    }
    return out;
  }

  private async gate(): Promise<boolean> {
    const { client, meta, explorerGate, settings } = this.deps;
    if (explorerGate) {
      const ok = await explorerGate.waitWhileBehind(
        () => this.running,
        this.logger,
        settings.pollIntervalMs,
        "v4 swap reconcile",
        (ms) => this.background.sleep(ms),
      );
      if (!ok) return false;
    }
    return waitWhileDexLiveLagHigh(
      () => this.running,
      client,
      meta,
      this.logger,
      settings.pollIntervalMs,
      "v4 swap reconcile",
      (ms) => this.background.sleep(ms),
    );
  }

  /** Unix seconds below which no swap is dispatched (RECONCILE_RETENTION_SAFETY_HOURS); null = retention off. */
  private retentionCutoffTs(): number | null {
    const hours = this.deps.settings.swapRetentionHours;
    if (hours <= 0) return null;
    return Math.floor(this.now() / 1000) - (hours - RECONCILE_RETENTION_SAFETY_HOURS) * 3600;
  }

  private async computeWindow(): Promise<Window | null> {
    const watermark = await this.deps.meta.getNumber(META_DEX_LAST_BLOCK);
    if (watermark === undefined) return null;
    const high = watermark - RECONCILE_HIGH_MARGIN_BLOCKS;
    if (high < 0) return null;
    // Fresh, not the hour-old cache: the pass compares this low against the
    // coverage floor, which the live per-swap cutoff may already have raised
    // past a stale cached block (that would re-queue up to an hour of blocks
    // every pass).
    const low = await this.lowBound(high, true);
    if (low === null || low > high) return null;
    return { low, high };
  }

  /** First block whose timestamp is at or past the retention-safe cutoff. */
  private async lowBound(high: number, fresh = false): Promise<number | null> {
    const { settings, meta } = this.deps;
    if (settings.swapRetentionHours <= 0) {
      // Nothing is pruned from here on, so no refill row is wasted at any
      // depth; rows an earlier, shorter retention pruned are still archived.
      const floor = await meta.getNumber(META_DEX_BACKFILL_FLOOR);
      return floor ?? Math.max(0, high - settings.backfillBlocks);
    }
    if (settings.swapRetentionHours <= RECONCILE_RETENTION_SAFETY_HOURS) return null;
    const now = this.now();
    if (!fresh && this.lowCache && now - this.lowCache.at < LOW_BOUND_TTL_MS) return this.lowCache.block;
    const cutoffTs = this.retentionCutoffTs();
    if (cutoffTs === null) return null;
    const lo = Math.min(this.lowCache?.block ?? 0, high);
    const block = await this.firstBlockAtOrAfter(cutoffTs, lo, high);
    this.lowCache = { at: now, cutoffTs, block };
    return block;
  }

  private async firstBlockAtOrAfter(ts: number, lo: number, hi: number): Promise<number> {
    const { client } = this.deps;
    if ((await client.getBlockTimestamp(hi)) < ts) return hi + 1;
    let a = lo;
    let b = hi;
    while (a < b) {
      const mid = Math.floor((a + b) / 2);
      if ((await client.getBlockTimestamp(mid)) >= ts) b = mid;
      else a = mid + 1;
    }
    return a;
  }

  /**
   * Re-bases the checkpoint on this pass's window. Below the window nothing
   * is tracked: deferred pieces are trimmed, dirty entries dropped, refills
   * clamped — and the coverage floor rises to the low with them, so none of
   * that is ever claimed covered. When the window reaches below the floor, the
   * band [win.low, floor) is queued in `deferred` (swept once the gap ledger
   * no longer owes it, exactly like a drained gap range).
   */
  private clampToWindow(st: ReconcileState, win: Window): void {
    if (st.frontier === null) {
      st.frontier = win.low;
      st.coveredFrom = win.low;
    }
    // Never above the frontier: [frontier, …) is the frontier sweep's anyway.
    const floor = Math.min(st.coveredFrom ?? st.frontier, st.frontier);
    if (win.low < floor) {
      st.deferred = mergeRanges([...st.deferred, [win.low, floor - 1]]);
      this.logger.info("v4 swap reconcile: window now reaches below the covered range — queued for a check", {
        from: win.low,
        to: floor - 1,
        blocks: floor - win.low,
      });
    }
    st.coveredFrom = win.low;
    if (st.frontier < win.low) st.frontier = win.low;
    st.deferred = st.deferred
      .filter(([, b]) => b >= win.low)
      .map(([a, b]): Range => [Math.max(a, win.low), b]);
    for (const [id, [, hi]] of Object.entries(st.dirty)) {
      // Every sighting is past the retention-safe bound: nothing left to refill.
      if (hi < win.low) delete st.dirty[id];
    }
  }

  private count(st: ReconcileState, key: keyof ReconcileTotals, n: number): void {
    st.totals[key] += n;
    this.pass[key] += n;
  }

  private async loadState(): Promise<ReconcileState> {
    if (this.state) return this.state;
    const key = this.managers.join(",");
    let parsed: ReconcileState | undefined;
    try {
      const raw = await this.deps.meta.get(META_V4_SWAP_RECONCILE);
      if (raw) {
        const candidate = JSON.parse(raw) as ReconcileState;
        if (candidate && candidate.v === 1 && candidate.managers === key && isValidState(candidate)) {
          parsed = candidate;
        } else {
          this.logger.warn("v4 swap reconcile: checkpoint unusable (manager set changed?) — starting a full sweep");
        }
      }
    } catch (err) {
      if (err instanceof SyntaxError) {
        this.logger.warn("v4 swap reconcile: checkpoint unparseable — starting a full sweep");
      } else {
        throw err;
      }
    }
    if (parsed) {
      parsed.totals = { ...zeroTotals(), ...parsed.totals };
      if (typeof parsed.coveredFrom !== "number") parsed.coveredFrom = null;
    }
    this.state = parsed ?? freshState(key);
    if (parsed) {
      this.logger.info("v4 swap reconcile: resuming from checkpoint", {
        mode: parsed.mode,
        passId: parsed.passId,
        frontier: parsed.frontier,
        coveredFrom: parsed.coveredFrom,
        dirtyPools: Object.keys(parsed.dirty).length,
        deferredRanges: parsed.deferred.length,
      });
    }
    return this.state;
  }

  private async maybePersist(st: ReconcileState, win: Window): Promise<void> {
    this.chunksSincePersist += 1;
    if (
      this.chunksSincePersist >= PERSIST_EVERY_CHUNKS ||
      this.now() - this.lastPersistAt >= PERSIST_EVERY_MS
    ) {
      await this.persist(st, win);
    }
  }

  private async persist(st: ReconcileState, win: Window): Promise<void> {
    await this.deps.meta.set(META_V4_SWAP_RECONCILE, JSON.stringify(st));
    this.lastPersistAt = this.now();
    this.chunksSincePersist = 0;
    if (st.mode === "full" && st.fullTarget !== null && st.frontier !== null) {
      this.deps.tracker?.update(V4_SWAP_RECONCILE_TASK, {
        current: Math.max(0, st.frontier - win.low),
        total: Math.max(1, st.fullTarget - win.low + 1),
        detail: this.detail(st),
      });
    }
  }

  private detail(st: ReconcileState): string {
    const t = st.totals;
    const fmt = (n: number) => n.toLocaleString("en-US");
    return (
      `${st.mode} · pass ${st.passId} · ${fmt(t.refilled)} refilled (${fmt(t.refilledUnpriced)} unpriced) · ` +
      `${fmt(t.skippedUnknown)} skipped (pool unknown) · ${fmt(Object.keys(st.dirty).length)} pools pending` +
      (st.deferred.length > 0 ? ` · ${fmt(deferredBlocks(st))} blocks deferred` : "") +
      (st.frontier !== null ? ` · frontier ${fmt(st.frontier)}` : "")
    );
  }

  private summary(st: ReconcileState): Record<string, unknown> {
    return {
      passId: st.passId,
      mode: st.mode,
      frontier: st.frontier,
      coveredFrom: st.coveredFrom,
      pass: { ...this.pass },
      totals: { ...st.totals },
      deferredRanges: st.deferred.length,
      deferredBlocks: deferredBlocks(st),
      dirtyPools: Object.keys(st.dirty).length,
      unknownDropsSinceBoot: this.deps.sink.unknownV4PoolDrops?.() ?? null,
    };
  }
}

function zeroTotals(): ReconcileTotals {
  return {
    chunks: 0,
    nodeSwaps: 0,
    present: 0,
    refilled: 0,
    skippedUnknown: 0,
    belowRetention: 0,
    refilledUnpriced: 0,
  };
}

function freshState(managers: string): ReconcileState {
  return {
    v: 1,
    managers,
    passId: 0,
    mode: "full",
    frontier: null,
    coveredFrom: null,
    fullTarget: null,
    deferred: [],
    dirty: {},
    refill: null,
    totals: zeroTotals(),
  };
}

function deferredBlocks(st: ReconcileState): number {
  return st.deferred.reduce((n, [a, b]) => n + (b - a + 1), 0);
}

function isValidState(s: ReconcileState): boolean {
  return (
    (s.mode === "full" || s.mode === "trailing") &&
    Array.isArray(s.deferred) &&
    typeof s.dirty === "object" &&
    s.dirty !== null &&
    typeof s.totals === "object" &&
    s.totals !== null
  );
}

/** Sort and coalesce overlapping or adjacent inclusive ranges. */
export function mergeRanges(ranges: Range[]): Range[] {
  const sorted = ranges.filter(([a, b]) => a <= b).sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  const out: Range[] = [];
  for (const [a, b] of sorted) {
    const last = out[out.length - 1];
    if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/** Pieces of `base` not covered by `cut` (sorted, merged). */
export function subtractRanges(base: Range, cut: Range[]): Range[] {
  const out: Range[] = [];
  let from = base[0];
  for (const [a, b] of cut) {
    if (b < from) continue;
    if (a > base[1]) break;
    if (a > from) out.push([from, Math.min(a - 1, base[1])]);
    from = Math.max(from, b + 1);
    if (from > base[1]) break;
  }
  if (from <= base[1]) out.push([from, base[1]]);
  return out;
}

/** Pieces of `base` covered by `cut` (sorted, merged). */
export function intersectRanges(base: Range, cut: Range[]): Range[] {
  const out: Range[] = [];
  for (const [a, b] of cut) {
    if (b < base[0]) continue;
    if (a > base[1]) break;
    out.push([Math.max(a, base[0]), Math.min(b, base[1])]);
  }
  return out;
}

/** `set` (sorted, merged) minus `r`. */
export function removeRange(set: Range[], r: Range): Range[] {
  const out: Range[] = [];
  for (const piece of set) out.push(...subtractRanges(piece, [r]));
  return out;
}

/** Membership in sorted, merged ranges. */
export function inRanges(ranges: Range[], block: number): boolean {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const [a, b] = ranges[mid];
    if (block < a) hi = mid - 1;
    else if (block > b) lo = mid + 1;
    else return true;
  }
  return false;
}
