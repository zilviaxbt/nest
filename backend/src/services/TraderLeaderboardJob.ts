import { waitWhileDexLiveLagHigh } from "../indexer/dexLivePriority";
import type {
  IChainClient,
  ILifecycle,
  ILogger,
  IMetaRepository,
  ITraderPnlRepository,
} from "../interfaces";

/**
 * Rewrites the global Top Traders board (trader_leaderboard) from the
 * trader_pnl accumulators on a timer — the API reads the small refreshed
 * table and NEVER scans trader_pnl. Eligibility floors applied here keep
 * the board honest ("min N trades · $M volume" is printed on the page) and
 * the table small. The whole rewrite is one transaction/statement, so
 * readers never see a half-refreshed board.
 *
 * Two things gate the rewrite:
 *
 * 1. The history seed must have run. trader_pnl starts EMPTY and the live
 *    path only fills it forward, so a board built minutes after a fresh
 *    deploy would rank whoever happened to trade during those minutes while
 *    the page calls it "all-time realized PnL … from the full-history
 *    archive". Until scripts/seed-trader-pnl.mjs records its watermark there
 *    is no board at all, which is what the page's empty state already says.
 * 2. The DEX live-lag gate. This is a full GROUP BY over a multi-million-row
 *    table on a disk-I/O-bound box; house rule is that background work yields
 *    to the live tail.
 */

/** dex_meta key written by scripts/seed-trader-pnl.mjs on success. */
export const META_TRADER_PNL_SEEDED = "traderPnlSeededThroughBlock";

export interface TraderLeaderboardJobConfig {
  readonly refreshMs: number;
  readonly minTrades: number;
  readonly minVolumeUsd: number;
}

export class TraderLeaderboardJob implements ILifecycle {
  private readonly logger: ILogger;
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private stopped = false;
  private warnedUnseeded = false;

  constructor(
    private readonly traderPnl: ITraderPnlRepository,
    private readonly config: TraderLeaderboardJobConfig,
    logger: ILogger,
    private readonly client?: IChainClient,
    private readonly meta?: IMetaRepository,
  ) {
    this.logger = logger.child("trader-leaderboard");
  }

  public async start(): Promise<void> {
    // First refresh soon after boot (deferred so it never competes with
    // boot-time SQL), then steady cadence.
    const kick = setTimeout(() => void this.refresh(), 45_000);
    kick.unref?.();
    this.timer = setInterval(() => void this.refresh(), this.config.refreshMs);
    this.timer.unref?.();
    this.logger.info("started", {
      refreshMs: this.config.refreshMs,
      minTrades: this.config.minTrades,
      minVolumeUsd: this.config.minVolumeUsd,
    });
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async refresh(): Promise<void> {
    if (this.running) return; // a slow refresh must not stack another
    this.running = true;
    try {
      if (!(await this.seeded())) return;
      if (this.meta && this.client) {
        const mayProceed = await waitWhileDexLiveLagHigh(
          () => !this.stopped,
          this.client,
          this.meta,
          this.logger,
          15_000,
          "Top Traders refresh",
        );
        if (!mayProceed) return;
      }
      const started = Date.now();
      const rows = await this.traderPnl.refreshLeaderboard({
        minTrades: this.config.minTrades,
        minVolumeUsd: this.config.minVolumeUsd,
        computedTs: Math.floor(Date.now() / 1000),
      });
      this.logger.debug("Top Traders board refreshed", {
        rows,
        ms: Date.now() - started,
      });
    } catch (err) {
      // Loud, not debug: a refresh that keeps failing leaves a stale board on
      // a page that prints how fresh it is, so this must be visible in logs.
      this.logger.error("Top Traders refresh failed; next tick retries", {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.running = false;
    }
  }

  /** True once the history seed has recorded its watermark. */
  private async seeded(): Promise<boolean> {
    if (!this.meta) return true; // no meta wired (tests) — nothing to check
    const through = await this.meta.getNumber(META_TRADER_PNL_SEEDED);
    if (through !== undefined && through > 0) return true;
    if (!this.warnedUnseeded) {
      this.warnedUnseeded = true;
      this.logger.info(
        "Top Traders board withheld — trader_pnl has no history seed yet; " +
          "run scripts/seed-trader-pnl.mjs (the page shows its empty state until then)",
      );
    }
    return false;
  }
}
