import {
  DEX_LIVE_LAG_YIELD_BLOCKS,
  dexLiveLagBlocks,
} from "../indexer/dexLivePriority";
import { demoPinAddress } from "./automatedTrader";
import type {
  IChainClient,
  ILifecycle,
  ILogger,
  IMetaRepository,
  ITraderPnlRepository,
} from "../interfaces";
import { BackgroundWork } from "../lifecycle/BackgroundWork";

/**
 * Rewrites the global Top Traders board (trader_leaderboard) from the
 * trader_pnl accumulators on a timer — the API reads the small refreshed
 * table and NEVER scans trader_pnl. Eligibility floors applied here keep
 * the board honest ("min N trades · $M volume" is printed on the page) and
 * the table small. The whole rewrite is one transaction/statement, so
 * readers never see a half-refreshed board, and it writes only the rows
 * whose figures moved; the board's freshness is a separate stamp.
 *
 * Two things gate the rewrite:
 *
 * 1. The history seed must have run. trader_pnl starts EMPTY and the live
 *    path only fills it forward, so a board built minutes after a fresh
 *    deploy would rank whoever happened to trade during those minutes while
 *    the page calls it "all-time realized PnL … from the full-history
 *    archive". Until scripts/seed-trader-pnl.mjs records its watermark there
 *    is no board at all, which is what the page's empty state already says.
 * 2. The DEX live-lag gate. This is a ~30s GROUP BY over a multi-million-row
 *    table on a disk-I/O-bound box; house rule is that background work yields
 *    to the live tail. It YIELDS BY SKIPPING THE TICK, with a staleness
 *    ceiling — it never blocks waiting for the gate.
 *
 *    Blocking was the first attempt and it was wrong twice over. The live tail
 *    thrashes (skip-ahead, catch-up, skip-ahead), so lag rarely sits under the
 *    resume line and the board simply never published — observed in production
 *    2026-08-23: "paused — yielding RPC to live tail {lag:1480}" with an empty
 *    board behind it. And blocking used the SHARED waitWhileDexLiveLagHigh,
 *    whose suppression is process-global: a refresh sitting in that loop would
 *    have held down every other gated job too. This refresh issues no RPC at
 *    all, so it reads the lag and decides for itself.
 */

/** dex_meta key written by scripts/seed-trader-pnl.mjs on success. */
export const META_TRADER_PNL_SEEDED = "traderPnlSeededThroughBlock";

/**
 * Lag above which this refresh stands down — deliberately well above the
 * shared DEX_LIVE_LAG_YIELD_BLOCKS (500).
 *
 * That 500-block line exists to protect the live tail's RPC budget from
 * history and backfill jobs. This refresh issues NO RPC: it is one bounded
 * ~30s SQL aggregate over a table with eligibility floors. Holding it to the
 * RPC line meant routine tail oscillation — which on this disk-bound box is
 * near-constant — skipped every ordinary tick, and the board only ever
 * published when it hit the staleness ceiling. Measured in production
 * 2026-08-23: 48 minutes between refreshes on a page that prints how fresh it
 * is. Standing down now means genuine trouble, not routine wobble.
 */
const YIELD_ABOVE_BLOCKS = DEX_LIVE_LAG_YIELD_BLOCKS * 3;

export interface TraderLeaderboardJobConfig {
  readonly refreshMs: number;
  readonly minTrades: number;
  readonly minVolumeUsd: number;
}

export class TraderLeaderboardJob implements ILifecycle {
  private readonly logger: ILogger;
  private timer: ReturnType<typeof setInterval> | null = null;
  private kick: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  /** The refresh in flight, for stop() to wait on. */
  private readonly background = new BackgroundWork();
  private warnedUnseeded = false;
  /** 0 = never refreshed in this process. */
  private lastRefreshMs = 0;
  /** Past this with no refresh, publish even if the tail is busy. */
  private readonly maxStaleMs: number;

  constructor(
    private readonly traderPnl: ITraderPnlRepository,
    private readonly config: TraderLeaderboardJobConfig,
    logger: ILogger,
    private readonly client?: IChainClient,
    private readonly meta?: IMetaRepository,
  ) {
    this.logger = logger.child("trader-leaderboard");
    // Two skipped ticks is a fair yield; beyond that the page's "refreshed X
    // ago" starts telling a story the data does not support. Was four, which
    // let the board reach 48 minutes old in production.
    this.maxStaleMs = Math.max(15 * 60_000, config.refreshMs * 2);
  }

  public async start(): Promise<void> {
    // First refresh soon after boot (deferred so it never competes with
    // boot-time SQL), then steady cadence.
    this.background.reset();
    this.kick = setTimeout(() => this.background.run(() => this.refresh()), 45_000);
    this.kick.unref?.();
    this.timer = setInterval(() => this.background.run(() => this.refresh()), this.config.refreshMs);
    this.timer.unref?.();
    // A fabricated row on a board that claims every number has a receipt must
    // never be quiet. This warns on every boot until the env is cleared.
    const demoPin = demoPinAddress();
    if (demoPin) {
      this.logger.warn(
        "TRADER_BOARD_DEMO_PIN IS SET — a placeholder row is pinned at #1 of the Top Traders board " +
          "with INVENTED figures. Demo only. Clear TRADER_BOARD_DEMO_PIN in backend/.env before launch.",
        { pinned: demoPin },
      );
    }
    this.logger.info("started", {
      refreshMs: this.config.refreshMs,
      minTrades: this.config.minTrades,
      minVolumeUsd: this.config.minVolumeUsd,
    });
  }

  /** Resolves once the refresh in flight has published (one statement; it is not cut short). */
  public async stop(): Promise<void> {
    if (this.kick) clearTimeout(this.kick);
    this.kick = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.background.settle();
  }

  private async refresh(): Promise<void> {
    if (this.running) return; // a slow refresh must not stack another
    this.running = true;
    try {
      if (!(await this.seeded())) return;
      if (await this.shouldYield()) return;
      const started = Date.now();
      // Rows WRITTEN, not board size: unchanged rows are skipped, so a steady
      // board reports ~0 and that is still a successful refresh.
      const written = await this.traderPnl.refreshLeaderboard({
        minTrades: this.config.minTrades,
        minVolumeUsd: this.config.minVolumeUsd,
        computedTs: Math.floor(Date.now() / 1000),
      });
      this.lastRefreshMs = Date.now();
      this.logger.debug("Top Traders board refreshed", {
        written,
        ms: Date.now() - started,
      });
    } catch (err) {
      // Loud, not debug: a refresh that keeps failing leaves a stale board on
      // a page that prints how fresh it is, so this must be visible in logs.
      this.background.logFailure(this.logger, "error", "Top Traders refresh failed; next tick retries", {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.running = false;
    }
  }

  /**
   * Yield to the live tail by SKIPPING this tick — never by waiting. Past
   * `maxStaleMs` with no successful refresh we go ahead anyway: a board that
   * never publishes is a worse outcome than one bounded aggregate landing
   * while the tail is busy, and on a thrashing tail the lag may never settle.
   */
  private async shouldYield(): Promise<boolean> {
    if (!this.meta || !this.client) return false;
    const lag = await dexLiveLagBlocks(this.client, this.meta);
    if (lag === null || lag <= YIELD_ABOVE_BLOCKS) return false;

    // Staleness is a property of the BOARD, not of this process. Using process
    // age would force a full aggregate on every restart, which is exactly when
    // the box is busiest; and the board's refresh stamp survives restarts.
    // A board that has never been computed at all is infinitely stale, so it
    // publishes immediately whatever the tail is doing.
    const at =
      this.lastRefreshMs > 0
        ? this.lastRefreshMs
        : await this.traderPnl
            .leaderboardComputedTs()
            .then((ts) => (ts != null && ts > 0 ? ts * 1000 : null))
            .catch(() => null);
    const since = at === null ? Infinity : Date.now() - at;
    if (since >= this.maxStaleMs) {
      this.logger.info("Top Traders refresh proceeding despite live lag — board would go stale", {
        lag,
        staleForMs: since === Infinity ? null : since,
      });
      return false;
    }
    this.logger.debug("Top Traders refresh skipped this tick — yielding to live tail", { lag });
    return true;
  }

  /** True once the history seed has recorded its watermark. */
  private async seeded(): Promise<boolean> {
    if (!this.meta) return true; // no meta wired (tests) — nothing to check
    const through = await this.meta.getNumber(META_TRADER_PNL_SEEDED);
    if (through !== undefined && through > 0) return true;
    // Actively EMPTY the board rather than merely skipping. The read path has
    // no seeded check, so a board left populated over an unseeded trader_pnl
    // keeps serving stale figures whose drill-downs are blank. Withholding has
    // to be a fact about the table, not an intention in this job.
    await this.traderPnl.clearLeaderboard().catch(() => undefined);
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
