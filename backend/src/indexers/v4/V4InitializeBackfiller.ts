import type {
  IAbiRegistry,
  IBackfillTracker,
  IChainClient,
  ILifecycle,
  ILogDecoder,
  ILogger,
  IMetaRepository,
} from "../../interfaces";
import { waitWhileDexLiveLagHigh } from "../../indexer/dexLivePriority";
import { BackgroundWork } from "../../lifecycle/BackgroundWork";
import { SkippedBlocks, getLogsSplit, registerInitializes, sleep } from "./initializeScan";
import type { V4PoolIndexer } from "./V4PoolIndexer";

/** Checkpoint cursor: every block below it has been fully walked. */
const META_CURSOR = "v4InitBackfillBlock";
/** Manager-set identity of the completed walk. */
const META_FOR = "v4InitBackfillFor";
/** Walk version the stored checkpoint was written under (absent = 1). */
const META_VERSION = "v4InitBackfillVersion";
/** Inclusive end of a one-time version re-walk; absent or "" = walk to head. */
const META_REWALK_TO = "v4InitBackfillRewalkTo";
/**
 * 2 (2026-10-02): version 1 persisted `chunkEnd + 1` after a graceful stop
 * mid-chunk, so each truncated chunk's suffix was never walked — 8,151
 * Initializes below the completed cursor 45,408,032 had no pairs row.
 */
export const V4_INIT_WALK_VERSION = 2;
/** Blocks per getLogs request (address+topic filtered = cheap on the node). */
const CHUNK = 50_000;
/** Pause between chunks — the DB writer is the box's scarce resource. */
const CHUNK_PAUSE_MS = 500;
/** Pause between pool inserts within a chunk (metadata ensure = eth_calls). */
const EVENT_PAUSE_MS = 20;
/** Sleep between live-lag gate probes while the tail is behind. */
const GATE_POLL_MS = 2_000;

export interface V4InitializeBackfillerOptions {
  readonly chunkPauseMs?: number;
  readonly eventPauseMs?: number;
  readonly gatePollMs?: number;
}

/**
 * Checkpointed walk over the PoolManager's `Initialize` history.
 *
 * The live tail only sees v4 pools created after enablement; every pool
 * initialized before that would leave its swaps permanently unattributable
 * (the v4 swap path resolves pools cache/DB-only — no lazy chain fallback
 * exists for a PoolId). This walks genesis→head once, feeding each
 * Initialize of a pool without a pair row through the same V4PoolIndexer as
 * the live path, then marks itself done. The cursor only ever covers fully
 * processed blocks: a stop mid-chunk persists the block of the first
 * unprocessed log, so a restart re-walks from there. Consults the DEX live-lag
 * gate before every chunk.
 *
 * Version re-walk: a checkpoint written by an older walk version is walked
 * again ONCE from genesis. When that older walk had completed, the re-walk
 * ends at its old cursor − 1 (everything above was ingested by the live tail
 * or sits in the gap ledger, which V4InitializePrepass scans); an unfinished
 * one walks on to head as before. Registration skips pools that already have
 * a row, so the re-walk costs one getLogs per chunk plus one batched pairs
 * read per chunk with Initializes, and writes only the missing pools. Crash
 * safety: the end bound is written before the completion marker is cleared,
 * and the version last.
 */
export class V4InitializeBackfiller implements ILifecycle {
  private readonly logger: ILogger;
  private readonly managers: string[];
  private readonly topic0: string | undefined;
  private readonly chunkPauseMs: number;
  private readonly eventPauseMs: number;
  private readonly gatePollMs: number;
  private running = false;
  /** The walk, for stop() to wait on. */
  private readonly background = new BackgroundWork();

  constructor(
    private readonly client: IChainClient,
    private readonly decoder: ILogDecoder,
    private readonly poolIndexer: V4PoolIndexer,
    private readonly meta: IMetaRepository,
    registry: IAbiRegistry,
    managers: string[],
    logger: ILogger,
    private readonly tracker?: IBackfillTracker,
    options: V4InitializeBackfillerOptions = {},
  ) {
    this.logger = logger.child("v4-init-backfill");
    this.managers = managers.map((m) => m.toLowerCase());
    this.topic0 = registry.topicsForEvents(["Initialize"])[0];
    this.chunkPauseMs = options.chunkPauseMs ?? CHUNK_PAUSE_MS;
    this.eventPauseMs = options.eventPauseMs ?? EVENT_PAUSE_MS;
    this.gatePollMs = options.gatePollMs ?? GATE_POLL_MS;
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
    this.background.reset();
    void this.background.track(this.run());
  }

  /** Resolves once the walk has stopped at its next log and saved its cursor. */
  public async stop(): Promise<void> {
    this.running = false;
    await this.background.settle();
  }

  private backfillKey(): string {
    return [...this.managers].sort().join(",");
  }

  private async run(): Promise<void> {
    try {
      const head = await this.client.getBlockNumber();
      await this.upgradeWalkVersion();

      const doneFor = await this.meta.get(META_FOR);
      if (doneFor === this.backfillKey()) {
        this.tracker?.markComplete("v4-pools");
        this.logger.info("Skipped — v4 Initialize history already walked");
        return;
      }
      let cursor = parseBlock(await this.meta.get(META_CURSOR)) ?? 0;
      const rewalkTo = parseBlock(await this.meta.get(META_REWALK_TO));
      const end = Math.min(head, rewalkTo ?? head);

      this.tracker?.start(
        "v4-pools",
        Math.max(0, end - cursor),
        `Walking v4 Initialize history ${cursor.toLocaleString()}–${end.toLocaleString()}`,
      );
      this.logger.info("Walking v4 Initialize history", { from: cursor, to: end, head, rewalk: rewalkTo !== undefined });

      let seen = 0;
      let pools = 0;
      const skipped = new SkippedBlocks(this.logger);
      const tsByBlock = new Map<number, number>();
      while (cursor <= end && this.running) {
        const proceed = await waitWhileDexLiveLagHigh(
          () => this.running,
          this.client,
          this.meta,
          this.logger,
          this.gatePollMs,
          "v4 Initialize walk",
          (ms) => this.background.sleep(ms),
        );
        if (!proceed) break;
        const chunkEnd = Math.min(end, cursor + CHUNK - 1);
        const logs = await getLogsSplit(
          this.client,
          { address: this.managers, topics: [this.topic0 as string] },
          cursor,
          chunkEnd,
          { mode: "skip", skipped },
        );
        logs.sort((a, b) => a.blockNumber - b.blockNumber || a.index - b.index);
        const batch = await registerInitializes(
          logs,
          { client: this.client, decoder: this.decoder, poolIndexer: this.poolIndexer },
          { isRunning: () => this.running, eventPauseMs: this.eventPauseMs, tsByBlock },
        );
        seen += batch.seen;
        pools += batch.registered;
        cursor = batch.stoppedAtBlock ?? chunkEnd + 1;
        await this.meta.set(META_CURSOR, String(cursor));
        this.tracker?.update("v4-pools", {
          current: Math.min(cursor, end),
          total: end,
          detail: `${pools} pools · at block ${Math.min(cursor, end).toLocaleString()}`,
        });
        if (batch.stoppedAtBlock !== undefined) break;
        await sleep(this.chunkPauseMs);
      }

      if (this.running && cursor > end) {
        await this.meta.set(META_FOR, this.backfillKey());
        if (rewalkTo !== undefined) await this.meta.set(META_REWALK_TO, "");
        this.tracker?.complete("v4-pools", `${pools} v4 pools ingested`);
        this.logger.info("v4 Initialize history walk complete", {
          pools,
          initializesSeen: seen,
          skippedBlocks: skipped.count,
          skippedSample: skipped.sample,
        });
      }
    } catch (err) {
      this.tracker?.fail("v4-pools", err instanceof Error ? err.message : String(err));
      this.background.logFailure(this.logger, "error", "v4 Initialize walk failed (resumes from checkpoint on restart)", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** One-time reset of a checkpoint written by an older walk version (see class doc). */
  private async upgradeWalkVersion(): Promise<void> {
    const version = parseBlock(await this.meta.get(META_VERSION)) ?? 1;
    if (version >= V4_INIT_WALK_VERSION) return;
    const cursor = parseBlock(await this.meta.get(META_CURSOR)) ?? 0;
    const completed = (await this.meta.get(META_FOR)) === this.backfillKey();
    const existingEnd = parseBlock(await this.meta.get(META_REWALK_TO));
    let rewalkTo = existingEnd;
    if (completed && cursor > 0 && existingEnd === undefined) {
      rewalkTo = cursor - 1;
      await this.meta.set(META_REWALK_TO, String(rewalkTo));
    }
    await this.meta.set(META_FOR, "");
    await this.meta.set(META_CURSOR, "0");
    await this.meta.set(META_VERSION, String(V4_INIT_WALK_VERSION));
    if (cursor > 0 || rewalkTo !== undefined) {
      this.logger.info("Re-walking v4 Initialize history once (walk version upgrade)", {
        fromVersion: version,
        toVersion: V4_INIT_WALK_VERSION,
        oldCursor: cursor,
        rewalkTo: rewalkTo ?? "head",
      });
    }
  }
}

/** Non-negative integer meta value, or undefined when absent, empty or malformed. */
function parseBlock(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}
