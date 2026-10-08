import type { IChainClient, ILogger } from "../interfaces";
import type { IExplorerMeta } from "../database/repositories/explorer";
import { META_EXPLORER_LAST_BLOCK } from "../indexers/core/CoreIndexer";

/**
 * Cross-pipeline politeness gate: pauses DEX backfill writers while the
 * EXPLORER — a different OS process, since 2026-08-25 usually a different box —
 * is far behind head.
 *
 * WHY (2026-08-31): GapReplayer already yields to the DEX live tail via
 * dexLivePriority, but its replay writes land on the same saturated SATA disk
 * the explorer's catch-up needs, and on 2026-08-31 they starved it. Both
 * pipelines share one Postgres, so the explorer's live watermark
 * (META_EXPLORER_LAST_BLOCK, written by CoreIndexer.commitWindow) is readable
 * from the indexer role; lag against chain head is the same signal
 * ExplorerGapHealer gates on from inside the explorer process.
 *
 * Same sticky hysteresis as the DEX gate (pause above the yield line, resume
 * only at the much-lower resume line) so a busy chain cannot flap it. The
 * thresholds are WIDER than the DEX gate's 500/150: the explorer routinely
 * trails head by a few hundred blocks (~10 blocks/s chain), and this gate must
 * fire only on genuine distress, never routine jitter.
 */
export const EXPLORER_LAG_YIELD_BLOCKS = 2_000;
export const EXPLORER_LAG_RESUME_BLOCKS = 500;
/**
 * Probe cache TTL. The gate is consulted once per replay chunk; without the
 * cache that would be one explorer-meta read + one getBlockNumber per chunk —
 * the FeeTierBackfiller lesson (round trips spent asking permission), aimed at
 * the exact database this gate exists to protect.
 */
export const EXPLORER_LAG_PROBE_TTL_MS = 15_000;
/**
 * Fail-open valve: if the explorer watermark has not MOVED for this long, the
 * explorer process is down (crash, hypervisor reboot, disabled env), not
 * behind — yielding cannot help a process that is not running, and gating on a
 * corpse would park gap replay forever. Warn loudly and stand down until the
 * watermark moves again.
 */
export const EXPLORER_WATERMARK_FROZEN_MS = 10 * 60_000;

/** The gate's last picture, for the ops snapshot. */
export interface ExplorerLagGateStatus {
  /** Sticky hold flag. Meaningless while `frozen` (the gate passes everything then). */
  suppressed: boolean;
  /** Last measured explorer lag; null = not gating (no watermark, frozen, or no picture). */
  lag: number | null;
  /** When the probe picture was taken (unix ms), null before the first probe. */
  cachedAt: number | null;
  /** True while the fail-open valve has the gate stood down (explorer watermark not moving). */
  frozen: boolean;
}

/** What GapReplayer depends on — one method (plus an optional reader), so tests stub it in a line. */
export interface IExplorerLagGate {
  waitWhileBehind(
    isRunning: () => boolean,
    logger: ILogger,
    sleepMs: number,
    label: string,
    /** The caller's own wait, when its stop() should cut a paused gate short (BackgroundWork.sleep). */
    sleep?: (ms: number) => Promise<void>,
  ): Promise<boolean>;
  status?(): ExplorerLagGateStatus;
}

export class ExplorerLagGate implements IExplorerLagGate {
  /** Sticky suppression, mirroring dexLivePriority's flag (per-instance:
   * Application wires one instance, shared by GapReplayer and V4SwapReconciler). */
  private suppressed = false;
  private cache?: { lag: number | null; at: number };
  /** Highest watermark seen and when it last advanced (frozen-valve state). */
  private lastMove?: { block: number; at: number };
  private frozenAnnounced = false;

  constructor(
    private readonly client: IChainClient,
    private readonly meta: Pick<IExplorerMeta, "getNumber">,
    /** Injectable clock for the cache/freeze tests. */
    private readonly now: () => number = Date.now,
  ) {}

  /** In-memory read of the gate's last decision inputs; never probes. */
  public status(): ExplorerLagGateStatus {
    return {
      suppressed: this.suppressed,
      lag: this.cache?.lag ?? null,
      cachedAt: this.cache?.at ?? null,
      frozen: this.frozenAnnounced,
    };
  }

  /**
   * Explorer live lag in blocks, cached for {@link EXPLORER_LAG_PROBE_TTL_MS}.
   * null means "do not gate": no watermark yet, watermark frozen (explorer
   * down), or no information at all.
   */
  private async lagBlocks(logger: ILogger): Promise<number | null> {
    const now = this.now();
    if (this.cache && now - this.cache.at < EXPLORER_LAG_PROBE_TTL_MS) return this.cache.lag;
    try {
      const last = await this.meta.getNumber(META_EXPLORER_LAST_BLOCK);
      if (last === undefined) {
        // No explorer has ever run against this store — nothing to protect.
        this.cache = { lag: null, at: now };
        return null;
      }
      if (!this.lastMove || last > this.lastMove.block) {
        this.lastMove = { block: last, at: now };
        if (this.frozenAnnounced) {
          this.frozenAnnounced = false;
          logger.info("Explorer watermark moving again — explorer-lag gate re-armed", { last });
        }
      } else if (now - this.lastMove.at > EXPLORER_WATERMARK_FROZEN_MS) {
        // Down, not behind.
        if (!this.frozenAnnounced) {
          this.frozenAnnounced = true;
          logger.warn("Explorer watermark FROZEN — explorer-lag gate standing down", {
            last,
            frozenForMs: now - this.lastMove.at,
          });
        }
        this.cache = { lag: null, at: now };
        return null;
      }
      const head = await this.client.getBlockNumber();
      const lag = Math.max(0, head - last);
      this.cache = { lag, at: now };
      return lag;
    } catch (err) {
      // Stale-ok: keep the last picture rather than flapping the gate on a
      // blip. With no picture at all, never block DEX work on the failure.
      logger.debug("Explorer lag probe failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      if (this.cache) {
        this.cache.at = now;
        return this.cache.lag;
      }
      return null;
    }
  }

  /**
   * Sleep until the explorer is healthy, or until `isRunning` returns false.
   * Returns true if work may proceed — the exact contract of
   * waitWhileDexLiveLagHigh, so callers gate on both with the same shape.
   */
  public async waitWhileBehind(
    isRunning: () => boolean,
    logger: ILogger,
    sleepMs: number,
    label: string,
    sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ): Promise<boolean> {
    let announced = false;
    while (isRunning()) {
      const lag = await this.lagBlocks(logger);
      if (lag !== null) {
        if (lag > EXPLORER_LAG_YIELD_BLOCKS) this.suppressed = true;
        else if (lag <= EXPLORER_LAG_RESUME_BLOCKS) this.suppressed = false;
      }
      // A stop() that landed during the probe ends the wait here, so the
      // caller starts no further work (the reading above still counts).
      if (!isRunning()) return false;
      if (lag === null) return true;
      if (!this.suppressed) {
        if (announced) {
          logger.info(`${label} resuming — explorer lag within budget`, { explorerLag: lag });
        }
        return true;
      }
      if (!announced) {
        logger.info(`${label} paused — yielding disk to explorer catch-up`, {
          explorerLag: lag,
          yieldAbove: EXPLORER_LAG_YIELD_BLOCKS,
          resumeAt: EXPLORER_LAG_RESUME_BLOCKS,
        });
        announced = true;
      }
      await sleep(sleepMs);
    }
    return false;
  }
}
