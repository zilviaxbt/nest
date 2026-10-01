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

export class ExplorerGapHealer implements ILifecycle {
  private readonly logger: ILogger;
  private running = false;
  /** Sticky gate state — true while healing is permitted. */
  private active = true;
  private lastLag: number | null = null;
  private range: { from: number; to: number } | null = null;
  private healedBlocksTotal = 0;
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
    void this.loop();
  }

  public async stop(): Promise<void> {
    this.running = false;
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
    if (owed.length === 0) return IDLE_SLEEP_MS;
    if (!(await this.permitted())) return GATE_SLEEP_MS;

    const gap = owed[0];
    const from = gap.fromBlock;
    const to = Math.min(gap.toBlock, from + CHUNK_BLOCKS - 1);
    const healed = await this.indexer.healRange(from, to);
    if (!healed) {
      // The window could not be prepared (RPC hiccup) — back off and retry the
      // same chunk; the range stays owed, which is the point.
      return GATE_SLEEP_MS;
    }

    if (to >= gap.toBlock) {
      await this.repos.gaps.remove(gap.fromBlock, gap.toBlock);
      this.logger.info("Gap healed", { from: gap.fromBlock, to: gap.toBlock });
      const next = owed[1];
      this.range = next ? { from: next.fromBlock, to: next.toBlock } : null;
    } else {
      await this.repos.gaps.advance(gap.fromBlock, gap.toBlock, to + 1);
      this.range = { from: to + 1, to: gap.toBlock };
    }
    this.healedBlocksTotal += to - from + 1;
    return CHUNK_SLEEP_MS;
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
          error: err instanceof Error ? err.message : String(err),
        });
      }
      await this.sleep(wait);
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms));
  }
}
