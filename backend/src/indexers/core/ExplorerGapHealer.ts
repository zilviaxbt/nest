import type { ILifecycle, ILogger } from "../../interfaces";
import { BackgroundWork } from "../../lifecycle/BackgroundWork";
import type { IExplorerRepositories, PartitionGateError } from "../../database/repositories/explorer";
import { isPartitionGateError } from "../../database/repositories/explorer";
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
 * so the range moves on. Blocked blocks are retried on a backoff (through the
 * fallback when configured, the node otherwise) whenever nothing else is
 * owed, so a block set aside during a node outage is not a permanent hole and
 * configuring a fallback later drains what the node could never serve.
 * Every block the fallback fills keeps its ledger row, marked healed via
 * 'fallback', and is counted on the dashboard record and logged as a warning,
 * so fallback use is always visible (owner, 2026-10-06).
 *
 * Partition gate errors (Explorer Plan A, amendment A8) are a closed gate,
 * never a chunk failure: a heal that fails because no partition holds its
 * blocks (MissingPartitionError) or because a still-plain table's cutover
 * CHECK rejects its rows (LegacyRangeViolation) says nothing about the node,
 * so it counts no attempt, never sends the chunk to block-by-block isolation
 * and never writes explorer_blocked_blocks. The chunk stays owed and retries
 * once the partition manager (told by CoreIndexer) has fixed the cause.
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
/** Blocked blocks retried per idle pass. */
const BLOCKED_DRAIN_PER_PASS = 8;
/** Candidates read per idle pass, before the backoff filter. */
const BLOCKED_CANDIDATES = BLOCKED_DRAIN_PER_PASS * 4;
/**
 * A blocked block is retried `attempts` hours after its last failure, up to a
 * day: a block set aside during an outage comes back within the hour, a block
 * the node really lost costs one failed envelope a day. Exported for the tests.
 */
export const BLOCKED_RETRY_BASE_MS = 60 * 60_000;
export const BLOCKED_RETRY_MAX_MS = 24 * 60 * 60_000;
/** Stored failure reasons are capped; RPC errors can carry whole responses. */
const REASON_MAX_CHARS = 500;

type OwedRange = { fromBlock: number; toBlock: number };

export function blockedRetryDelayMs(attempts: number): number {
  return Math.min(BLOCKED_RETRY_MAX_MS, BLOCKED_RETRY_BASE_MS * Math.max(1, attempts));
}

export class ExplorerGapHealer implements ILifecycle {
  private readonly logger: ILogger;
  private running = false;
  /** Set by stop(): long block-by-block work checks this, not `running`, so healOnce() stays drivable on its own. */
  private stopped = false;
  /** The loop, for stop() to wait on. */
  private readonly background = new BackgroundWork();
  /** Sticky gate state — true while healing is permitted. */
  private active = true;
  private lastLag: number | null = null;
  private range: { from: number; to: number } | null = null;
  private healedBlocksTotal = 0;
  /** Blocks in explorer_blocked_blocks: read at start and after every change to the ledger. */
  private blockedBlocksTotal = 0;
  /** Blocks the fallback RPC has filled (ledger rows healed via it), and when it last did. */
  private fallbackHealedTotal = 0;
  private lastFallbackHealAt: number | null = null;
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
    /** Read-only source for blocks the node cannot serve; unset = set them aside and retry via the node. */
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
    this.background.reset();
    await this.refreshLedger();
    void this.background.track(this.loop());
  }

  /**
   * Resolves once the pass in flight has finished. A chunk heal completes (or
   * fails, leaving the range owed); a block-by-block walk stops before its
   * next block, without advancing.
   */
  public async stop(): Promise<void> {
    this.running = false;
    this.stopped = true;
    await this.background.settle();
  }

  /** Sticky lag gate: the live tail always wins. Fails closed when head is unreadable. */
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
      await this.offerRecord();
    }
  }

  private async offerRecord(): Promise<void> {
    await this.record.offer(
      {
        active: this.active,
        lastLag: this.lastLag,
        range: this.range,
        healedBlocksTotal: this.healedBlocksTotal,
        blockedBlocks: this.blockedBlocksTotal,
        fallbackHealedBlocks: this.fallbackHealedTotal,
        lastFallbackHealAt: this.lastFallbackHealAt,
      },
      Date.now(),
      // Unchanged state is re-stamped only while a range is owed: with
      // nothing owed the reader judges the ledger clear and ignores age.
      { keepalive: this.range !== null },
    );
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
      if (isPartitionGateError(err)) return this.partitionGateClosed(err, from, to);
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

  /** A partition gate error: the range stays owed, no attempt is counted, nothing is set aside. */
  private partitionGateClosed(err: PartitionGateError, from: number, to: number): number {
    this.logger.warn("Gap chunk waits on the partition manager; not counted as a failure", {
      from,
      to,
      error: err.message,
    });
    return GATE_SLEEP_MS;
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
      this.background.logFailure(this.logger, "warn", "Gap chunk failed; will retry", {
        from,
        to,
        attempt: key.attempts,
        reason,
      });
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
   * explorer_blocked_blocks. The gate is re-checked before every block: if the
   * live tail falls behind, head becomes unreadable (a node outage would
   * otherwise set every remaining block aside) or stop() is called, the walk
   * ends without advancing — healed blocks are idempotent upserts and blocks
   * already set aside are retried from the ledger, so the next pass re-walks
   * the chunk and nothing is lost.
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
      if (this.stopped || !(await this.permitted())) {
        await this.walkInterrupted(from, to, n);
        return;
      }
      let outcome: "node" | "fallback" | "blocked" | "stopped";
      try {
        outcome = await this.healBlock(n);
      } catch (err) {
        if (!isPartitionGateError(err)) throw err;
        // Not the node's fault: stop here without advancing; the blocks set
        // aside so far stay in the ledger and the chunk stays owed.
        this.logger.warn("Block-by-block healing interrupted by a partition gate error; the chunk stays owed", {
          from,
          to,
          at: n,
          error: err.message,
        });
        await this.refreshLedger();
        return;
      }
      if (outcome === "stopped") {
        await this.walkInterrupted(from, to, n);
        return;
      }
      if (outcome === "blocked") blocked.push(n);
      else {
        healed += 1;
        if (outcome === "fallback") viaFallback += 1;
      }
      // A long walk (lost blocks cost a full retry envelope each) must not read
      // as a silent healer on the dashboard; the record gates its own writes.
      await this.offerRecord();
    }
    await this.advancePast(gap, next, to);
    this.healedBlocksTotal += healed;
    await this.refreshLedger();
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

  /** The walk ends without advancing; the next pass walks the chunk again. */
  private async walkInterrupted(from: number, to: number, at: number): Promise<void> {
    this.logger.info("Block-by-block healing interrupted; the chunk stays owed", {
      from,
      to,
      at,
      stopped: this.stopped,
    });
    await this.refreshLedger();
  }

  /**
   * One block: the node first, the fallback second, the blocked ledger last.
   * "stopped" when stop() began before the node healed the block: CoreIndexer
   * refuses every window from then on, which says nothing about the block, so
   * the fallback is not tried and nothing is set aside for it.
   */
  private async healBlock(n: number): Promise<"node" | "fallback" | "blocked" | "stopped"> {
    let reason: string;
    try {
      if (await this.indexer.healRange(n, n)) return "node";
      reason = "window could not be prepared";
    } catch (err) {
      if (isPartitionGateError(err)) throw err;
      reason = describe(err);
    }
    if (this.stopped) return "stopped";
    if (this.fallback) {
      try {
        if (await this.indexer.healRange(n, n, this.fallback)) {
          // Kept as the audit trail: this block's explorer rows came from the
          // fallback endpoint, not our node.
          const at = Date.now();
          await this.repos.gaps.markHealed(n, "fallback", reason.slice(0, REASON_MAX_CHARS), at);
          this.fallbackHealedTotal += 1;
          this.lastFallbackHealAt = at;
          this.logger.warn("Block filled from the fallback RPC — the node cannot serve it", { block: n, reason });
          return "fallback";
        }
        reason += "; fallback: window could not be prepared";
      } catch (err) {
        if (isPartitionGateError(err)) throw err;
        reason += `; fallback: ${describe(err)}`;
      }
    }
    await this.repos.gaps.recordBlocked(n, reason.slice(0, REASON_MAX_CHARS), Date.now());
    // Progress figure until the ledger is re-read at the end of the walk.
    this.blockedBlocksTotal += 1;
    return "blocked";
  }

  /**
   * With nothing owed, retry blocked blocks whose backoff has passed — through
   * the fallback RPC when one is configured, otherwise through the node — up
   * to BLOCKED_DRAIN_PER_PASS per pass, least recently tried first. A healed
   * block is marked healed (its row stays as the audit trail); a failed one is
   * re-stamped, which pushes its next try further out.
   */
  private async drainBlocked(): Promise<number> {
    const now = Date.now();
    const candidates = await this.repos.gaps.listBlocked(BLOCKED_CANDIDATES);
    const due = candidates
      .filter((b) => now - b.lastFailedTs >= blockedRetryDelayMs(b.attempts))
      .slice(0, BLOCKED_DRAIN_PER_PASS);
    if (due.length === 0) return IDLE_SLEEP_MS;
    const via = this.fallback;
    const source = via ? "fallback" : "node";
    let healed = 0;
    for (const b of due) {
      if (this.stopped || !(await this.permitted())) break;
      let reason: string;
      try {
        if (await this.indexer.healRange(b.blockNumber, b.blockNumber, via)) {
          await this.repos.gaps.markHealed(b.blockNumber, source, b.reason, Date.now());
          if (via) {
            this.logger.warn("Block filled from the fallback RPC — the node cannot serve it", {
              block: b.blockNumber,
              reason: b.reason,
            });
          }
          this.healedBlocksTotal += 1;
          healed += 1;
          continue;
        }
        reason = `${source}: window could not be prepared`;
      } catch (err) {
        if (isPartitionGateError(err)) {
          // The block is fine; the store is not ready for it. Leave its row as it was.
          this.logger.warn("Blocked-block retry waits on the partition manager", {
            block: b.blockNumber,
            error: err.message,
          });
          break;
        }
        reason = `${source}: ${describe(err)}`;
      }
      // Once stop() has begun CoreIndexer refuses every window, which is no
      // verdict on the block: its row, attempts and reason stay as they were.
      if (this.stopped) break;
      await this.repos.gaps.recordBlocked(b.blockNumber, reason.slice(0, REASON_MAX_CHARS), Date.now());
    }
    await this.refreshLedger();
    if (healed > 0) {
      this.logger.info("Blocked blocks healed", { healed, via: source, remaining: this.blockedBlocksTotal });
    }
    // A source that fails too gets the idle cadence, never a hot loop.
    return healed > 0 ? CHUNK_SLEEP_MS : IDLE_SLEEP_MS;
  }

  private async refreshLedger(): Promise<void> {
    try {
      const s = await this.repos.gaps.blockedSummary();
      this.blockedBlocksTotal = s.blocks;
      this.fallbackHealedTotal = s.fallbackHealed;
      this.lastFallbackHealAt = s.lastFallbackHealTs;
    } catch (err) {
      this.logger.debug("Could not read the blocked-block ledger; keeping the running count", {
        error: describe(err),
      });
    }
  }

  private async loop(): Promise<void> {
    // Let the live loop settle before competing for RPC.
    await this.sleep(15_000);
    while (this.running) {
      let wait = GATE_SLEEP_MS;
      try {
        wait = await this.healOnce();
      } catch (err) {
        this.background.logFailure(this.logger, "error", "Gap healing cycle failed; backing off", {
          error: describe(err),
        });
      }
      await this.sleep(wait);
    }
  }

  private sleep(ms: number): Promise<void> {
    return this.background.sleep(ms);
  }
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
