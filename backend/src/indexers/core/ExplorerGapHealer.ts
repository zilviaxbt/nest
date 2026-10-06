import type { ILifecycle, ILogger } from "../../interfaces";
import type { IExplorerRepositories } from "../../database/repositories/explorer";
import type { CoreIndexer } from "./CoreIndexer";
import { META_EXPLORER_LAST_BLOCK } from "./CoreIndexer";
import type { IChainClient } from "../../interfaces";
import {
  ChangeGatedRecord,
  EXPLORER_HEALER_KEEPALIVE_MS,
  EXPLORER_HEALER_KEY,
  type ExplorerHealerRecord,
} from "../../monitoring/metaRecords";

/**
 * Heals the block ranges the explorer's live tail skipped.
 *
 * WHY THIS EXISTS (owner ruling 2026-08-26): CoreIndexer's fast-forward is a
 * real safety valve — when the box falls far enough behind, jumping the
 * watermark to near-head is the only way to keep serving live data. But until
 * now the skipped range was simply *gone*: a silent hole in explorer history
 * that nothing ever healed. On 2026-08-26 one such jump lost 20,109 blocks and
 * the owner ruled it out entirely: "we should never have gaps — that defeats
 * the whole point of our product." CoreIndexer now RECORDS each skipped range
 * (explorer_gaps, written before the watermark rewrite); this worker walks
 * those ranges back into full history.
 *
 * Politeness, mirroring the DEX GapReplayer's hard-won rules:
 *  - The live tail ALWAYS wins: healing pauses whenever the explorer is more
 *    than PAUSE_LAG_BLOCKS behind head and only resumes under RESUME_LAG_BLOCKS
 *    (sticky hysteresis, so a busy chain cannot flap it).
 *  - Chunked with persisted progress: each healed chunk raises the range's
 *    lower bound, so a restart resumes instead of re-walking.
 *  - Never advances the live watermark (advanceLiveWatermark: false) — this is
 *    history repair, not the tail.
 *  - Idempotent by construction: every explorer write is an upsert, so a
 *    re-walked chunk is harmless.
 *
 * Blocks the node cannot serve (2026-10-06): after the node's restore, blocks
 * 76,520,462–468 answered `eth_getBlockByNumber` but had no hash-keyed header,
 * body or receipts, so `eth_getLogs` and `eth_getBlockReceipts` failed for
 * them forever. The healer retried that one 64-block chunk for hours while
 * 1.37M owed blocks waited behind it. A chunk that keeps failing is now healed
 * block by block: blocks the node serves heal as usual, and a block it cannot
 * serve is read from the fallback RPC when one is configured, or else set
 * aside in explorer_blocked_blocks — still owed, visibly, in its own ledger —
 * so the range moves on. With nothing else owed and a fallback configured,
 * the blocked ledger drains through it.
 */

/** Pause healing above this live lag; resume under RESUME_LAG_BLOCKS. */
export const EXPLORER_HEAL_PAUSE_LAG_BLOCKS = 500;
export const EXPLORER_HEAL_RESUME_LAG_BLOCKS = 150;
const PAUSE_LAG_BLOCKS = EXPLORER_HEAL_PAUSE_LAG_BLOCKS;
const RESUME_LAG_BLOCKS = EXPLORER_HEAL_RESUME_LAG_BLOCKS;
/** Blocks per healed chunk — the same order as a live window. */
const CHUNK_BLOCKS = 64;
/** Sleep between chunks; long sleep when there is nothing owed. */
const CHUNK_SLEEP_MS = 250;
const IDLE_SLEEP_MS = 60_000;
/** Gate re-check cadence while paused. */
const GATE_SLEEP_MS = 5_000;
/**
 * Consecutive failures of ONE chunk before it is healed block by block (see
 * isolate). Every failed attempt already spans the chain client's whole retry
 * envelope, so three attempts are the better part of an hour on one chunk: a
 * node that is down never gets here (the gate holds while head is unreadable),
 * a block the node has lost always does. Exported for the tests.
 */
export const CHUNK_MAX_ATTEMPTS = 3;
/** Blocked blocks retried through the fallback RPC per idle pass. */
const BLOCKED_DRAIN_PER_PASS = 8;
/** Stored failure reasons are capped; RPC errors can carry whole responses. */
const REASON_MAX_CHARS = 500;

type OwedRange = { fromBlock: number; toBlock: number };

export class ExplorerGapHealer implements ILifecycle {
  private readonly logger: ILogger;
  private running = false;
  /** Set by stop(): long block-by-block work checks this, not `running`, so healOnce() stays drivable on its own. */
  private stopped = false;
  /** Sticky gate state — true while healing is permitted. */
  private active = true;
  private lastLag: number | null = null;
  private range: { from: number; to: number } | null = null;
  private healedBlocksTotal = 0;
  /** Blocks in explorer_blocked_blocks: read once at start, then kept in step. */
  private blockedBlocksTotal = 0;
  /** The chunk currently failing and how often; null while chunks succeed. */
  private failing: { from: number; to: number; attempts: number } | null = null;
  /**
   * Healer state for the ops dashboard, which runs in the indexer process on
   * another machine and cannot see this one's memory.
   */
  private readonly record: ChangeGatedRecord<Omit<ExplorerHealerRecord, "updatedAt">>;

  constructor(
    private readonly repos: IExplorerRepositories,
    private readonly indexer: CoreIndexer,
    private readonly client: IChainClient,
    logger: ILogger,
    /** Read-only source for blocks the node cannot serve; unset = set them aside. */
    private readonly fallback?: IChainClient,
  ) {
    this.logger = logger.child("explorer-gap-heal");
    this.record = new ChangeGatedRecord(repos.meta, EXPLORER_HEALER_KEY, {
      keepaliveMs: EXPLORER_HEALER_KEEPALIVE_MS,
      stampField: "updatedAt",
      onError: (err) =>
        this.logger.debug("Could not persist healer state", {
          error: err instanceof Error ? err.message : String(err),
        }),
    });
  }

  public async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.stopped = false;
    try {
      this.blockedBlocksTotal = (await this.repos.gaps.blockedSummary()).blocks;
    } catch (err) {
      this.logger.debug("Could not read the blocked-block ledger; counting from zero", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    void this.loop();
  }

  public async stop(): Promise<void> {
    this.running = false;
    this.stopped = true;
  }

  /** Sticky lag gate: the live tail always wins. */
  private async permitted(): Promise<boolean> {
    try {
      const last = await this.repos.meta.getNumber(META_EXPLORER_LAST_BLOCK);
      if (last === undefined) return false;
      const head = await this.client.getBlockNumber();
      const lag = head - last;
      this.lastLag = lag;
      if (this.active && lag > PAUSE_LAG_BLOCKS) {
        this.active = false;
        this.logger.info("Healing paused — yielding to the live tail", { lag });
      } else if (!this.active && lag <= RESUME_LAG_BLOCKS) {
        this.active = true;
        this.logger.info("Healing resumed — live lag within budget", { lag });
      }
      return this.active;
    } catch {
      return false;
    }
  }

  /**
   * One pass: heal at most one chunk of the lowest owed range, then offer the
   * state record. Returns how long the caller should wait before the next
   * pass — so the loop owns only timing, and every decision here is testable
   * without timers.
   */
  public async healOnce(): Promise<number> {
    try {
      return await this.pass();
    } finally {
      await this.record.offer(
        {
          active: this.active,
          lastLag: this.lastLag,
          range: this.range,
          healedBlocksTotal: this.healedBlocksTotal,
          blockedBlocks: this.blockedBlocksTotal,
        },
        Date.now(),
        // Unchanged state is re-stamped only while a range is owed: with
        // nothing owed the reader judges the ledger clear and ignores age.
        { keepalive: this.range !== null },
      );
    }
  }

  private async pass(): Promise<number> {
    const owed = await this.repos.gaps.list();
    this.range = owed.length > 0 ? { from: owed[0].fromBlock, to: owed[0].toBlock } : null;
    if (owed.length === 0) return this.drainBlocked();
    if (!(await this.permitted())) return GATE_SLEEP_MS;

    const gap = owed[0];
    const next = owed[1];
    const from = gap.fromBlock;
    const to = Math.min(gap.toBlock, from + CHUNK_BLOCKS - 1);
    let healed: boolean;
    try {
      healed = await this.indexer.healRange(from, to);
    } catch (err) {
      return this.chunkFailed(gap, next, from, to, describe(err));
    }
    if (!healed) {
      // The window could not be prepared (RPC hiccup) — back off and retry the
      // same chunk; the range stays owed, which is the point. Counted like a
      // thrown failure, so a block the node has lost outright cannot pin the
      // healer either.
      return this.chunkFailed(gap, next, from, to, "window could not be prepared");
    }
    this.failing = null;
    await this.advancePast(gap, next, to);
    this.healedBlocksTotal += to - from + 1;
    return CHUNK_SLEEP_MS;
  }

  /** Raise the range past a healed chunk, or retire it when the chunk was its last. */
  private async advancePast(gap: OwedRange, next: OwedRange | undefined, to: number): Promise<void> {
    if (to >= gap.toBlock) {
      await this.repos.gaps.remove(gap.fromBlock, gap.toBlock);
      this.logger.info("Gap healed", { from: gap.fromBlock, to: gap.toBlock });
      this.range = next ? { from: next.fromBlock, to: next.toBlock } : null;
    } else {
      await this.repos.gaps.advance(gap.fromBlock, gap.toBlock, to + 1);
      this.range = { from: to + 1, to: gap.toBlock };
    }
  }

  /** Count a chunk failure; the same chunk failing CHUNK_MAX_ATTEMPTS times is isolated. */
  private async chunkFailed(
    gap: OwedRange,
    next: OwedRange | undefined,
    from: number,
    to: number,
    reason: string,
  ): Promise<number> {
    const current = this.failing;
    const key = current && current.from === from && current.to === to ? current : { from, to, attempts: 0 };
    key.attempts += 1;
    this.failing = key;
    if (key.attempts < CHUNK_MAX_ATTEMPTS) {
      this.logger.warn("Gap chunk failed; will retry", { from, to, attempt: key.attempts, reason });
      return GATE_SLEEP_MS;
    }
    this.failing = null;
    await this.isolate(gap, next, from, to, reason);
    return CHUNK_SLEEP_MS;
  }

  /**
   * Heal a chunk that keeps failing one block at a time, then move the range
   * past it. Blocks the node serves heal as usual; a block it cannot serve goes
   * through the fallback RPC when one is configured and otherwise into
   * explorer_blocked_blocks. Stopping mid-way leaves the range where it was —
   * healed blocks are idempotent upserts, so the next start re-walks them.
   */
  private async isolate(
    gap: OwedRange,
    next: OwedRange | undefined,
    from: number,
    to: number,
    chunkReason: string,
  ): Promise<void> {
    const blocked: number[] = [];
    let healed = 0;
    let viaFallback = 0;
    for (let n = from; n <= to; n++) {
      if (this.stopped) return;
      const outcome = await this.healBlock(n);
      if (outcome === "blocked") {
        blocked.push(n);
        continue;
      }
      healed += 1;
      if (outcome === "fallback") viaFallback += 1;
    }
    await this.advancePast(gap, next, to);
    this.healedBlocksTotal += healed;
    if (blocked.length > 0) {
      this.logger.error("Blocks the node cannot serve were set aside in explorer_blocked_blocks", {
        blocks: blocked.length,
        first: blocked[0],
        last: blocked[blocked.length - 1],
        healedAround: healed,
        viaFallback,
        reason: chunkReason,
      });
    } else {
      this.logger.warn("Chunk healed block by block after repeated failures", {
        from,
        to,
        viaFallback,
        reason: chunkReason,
      });
    }
  }

  /** One block: the node first, the fallback second, the blocked ledger last. */
  private async healBlock(n: number): Promise<"node" | "fallback" | "blocked"> {
    let reason: string;
    try {
      if (await this.indexer.healRange(n, n)) return "node";
      reason = "window could not be prepared";
    } catch (err) {
      reason = describe(err);
    }
    if (this.fallback) {
      try {
        if (await this.indexer.healRange(n, n, this.fallback)) return "fallback";
        reason += "; fallback: window could not be prepared";
      } catch (err) {
        reason += `; fallback: ${describe(err)}`;
      }
    }
    await this.repos.gaps.recordBlocked(n, reason.slice(0, REASON_MAX_CHARS), Date.now());
    // A re-isolated block (restart mid-chunk) is counted twice until the next
    // start re-reads the ledger; the record is a progress figure, not a ledger.
    this.blockedBlocksTotal += 1;
    return "blocked";
  }

  /**
   * With nothing owed and a fallback RPC configured, retry the blocked ledger a
   * few blocks at a time through it, least recently tried first. Configuring
   * the fallback later therefore drains what the node could never serve;
   * without one the ledger waits, visible on the dashboard.
   */
  private async drainBlocked(): Promise<number> {
    if (!this.fallback) return IDLE_SLEEP_MS;
    const blocked = await this.repos.gaps.listBlocked(BLOCKED_DRAIN_PER_PASS);
    if (blocked.length === 0) return IDLE_SLEEP_MS;
    if (!(await this.permitted())) return GATE_SLEEP_MS;
    let healed = 0;
    for (const b of blocked) {
      if (this.stopped) break;
      let reason: string;
      try {
        if (await this.indexer.healRange(b.blockNumber, b.blockNumber, this.fallback)) {
          await this.repos.gaps.removeBlocked(b.blockNumber);
          this.blockedBlocksTotal = Math.max(0, this.blockedBlocksTotal - 1);
          this.healedBlocksTotal += 1;
          healed += 1;
          continue;
        }
        reason = "fallback: window could not be prepared";
      } catch (err) {
        reason = `fallback: ${describe(err)}`;
      }
      await this.repos.gaps.recordBlocked(b.blockNumber, reason.slice(0, REASON_MAX_CHARS), Date.now());
    }
    if (healed > 0) {
      this.logger.info("Blocked blocks healed through the fallback RPC", {
        healed,
        remaining: this.blockedBlocksTotal,
      });
    }
    // A fallback that fails too gets the idle cadence, never a hot loop.
    return healed > 0 ? CHUNK_SLEEP_MS : IDLE_SLEEP_MS;
  }

  private async loop(): Promise<void> {
    // Let the live loop settle before competing for RPC.
    await this.sleep(15_000);
    while (this.running) {
      let wait = GATE_SLEEP_MS;
      try {
        wait = await this.healOnce();
      } catch (err) {
        this.logger.error("Gap healing cycle failed; backing off", {
          error: describe(err),
        });
      }
      await this.sleep(wait);
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms));
  }
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
