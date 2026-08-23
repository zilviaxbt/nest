import type { ILifecycle, ILogger, ITraderPnlRepository } from "../interfaces";

/**
 * Rewrites the global Top Traders board (trader_leaderboard) from the
 * trader_pnl accumulators on a timer — the API reads the small refreshed
 * table and NEVER scans trader_pnl. Eligibility floors applied here keep
 * the board honest ("min N trades · $M volume" is printed on the page) and
 * the table small. The whole rewrite is one transaction/statement, so
 * readers never see a half-refreshed board.
 */
export interface TraderLeaderboardJobConfig {
  readonly refreshMs: number;
  readonly minTrades: number;
  readonly minVolumeUsd: number;
}

export class TraderLeaderboardJob implements ILifecycle {
  private readonly logger: ILogger;
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(
    private readonly traderPnl: ITraderPnlRepository,
    private readonly config: TraderLeaderboardJobConfig,
    logger: ILogger,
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
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async refresh(): Promise<void> {
    if (this.running) return; // a slow refresh must not stack another
    this.running = true;
    try {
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
      this.logger.warn("Top Traders refresh failed; next tick retries", {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.running = false;
    }
  }
}
