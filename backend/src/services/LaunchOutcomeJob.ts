import {
  DEX_LIVE_LAG_YIELD_BLOCKS,
  dexLiveLagBlocks,
} from "../indexer/dexLivePriority";
import { applyCollapseLatch, launchOutcomeStatus } from "./deployerScore";
import type {
  IChainClient,
  ILifecycle,
  ILogger,
  IMetaRepository,
  IRepositories,
} from "../interfaces";
import type { LaunchOutcome } from "../types";
import { BackgroundWork } from "../lifecycle/BackgroundWork";

/**
 * Computes what became of each launch (docs/proposals/deployer-safety-score.md)
 * into launch_outcomes — the one heavy read per token (a candle scan for the
 * peak) done ONCE by a background job instead of per page view.
 *
 * Cadence: newest launches without an outcome first (a fresh token scores
 * within a tick), then refreshes — active and young rows hourly (young must
 * graduate promptly once they outlive the maturity window), settled weekly.
 * Batches first-pass the ~74k backlog in roughly two days at a size the
 * CPU-saturated box can absorb, behind the standard live-lag gate — the tail
 * skipping ahead and minting a gap costs far more than a slower backfill.
 */
const TICK_MS = 120_000;
const KICK_MS = 60_000;
const BATCH = 50;
/**
 * Refresh capacity reserved out of every batch even while the backfill has
 * missing rows queued — otherwise the ~day-long first pass (and any future
 * re-index) starves refreshes entirely and young rows sit unjudged past
 * maturity while their deployers' chips claim full coverage.
 */
const RESERVED_FOR_REFRESH = 20;
/**
 * Stand down at the SAME lag line as every other background job. This job
 * reads no RPC, which once justified a 3x-wider tolerance — but the box is
 * CPU- and disk-bound, so its candle scans compete for exactly the resources
 * the live tail needs. Worse, the wider line sat above the poller's own
 * skip-ahead threshold: the job kept working right up to the moment the tail
 * gave up and minted a gap. The live tail always wins (CLAUDE.md).
 */
const YIELD_ABOVE_BLOCKS = DEX_LIVE_LAG_YIELD_BLOCKS;

export class LaunchOutcomeJob implements ILifecycle {
  private readonly logger: ILogger;
  private timer: ReturnType<typeof setInterval> | null = null;
  private kick: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  /** The tick in flight, for stop() to wait on. */
  private readonly background = new BackgroundWork();

  constructor(
    private readonly repos: IRepositories,
    logger: ILogger,
    private readonly client?: IChainClient,
    private readonly meta?: IMetaRepository,
  ) {
    this.logger = logger.child("launch-outcomes");
  }

  public async start(): Promise<void> {
    this.background.reset();
    this.kick = setTimeout(() => this.background.run(() => this.tick()), KICK_MS);
    this.kick.unref?.();
    this.timer = setInterval(() => this.background.run(() => this.tick()), TICK_MS);
    this.timer.unref?.();
    this.logger.info("started", { batch: BATCH, tickMs: TICK_MS });
  }

  /** Resolves once the tick in flight has written its batch. */
  public async stop(): Promise<void> {
    if (this.kick) clearTimeout(this.kick);
    this.kick = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.background.settle();
  }

  private async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      if (this.meta && this.client) {
        const lag = await dexLiveLagBlocks(this.client, this.meta);
        if (lag !== null && lag > YIELD_ABOVE_BLOCKS) {
          this.logger.debug("Outcome tick skipped — live tail far behind", { lag });
          return;
        }
      }
      const nowSec = Math.floor(Date.now() / 1000);
      const missing = await this.repos.launchOutcomes.listMissing(BATCH - RESERVED_FOR_REFRESH);
      const due = await this.repos.launchOutcomes.listRefreshDue(nowSec, BATCH - missing.length);
      if (missing.length === 0 && due.length === 0) return;

      const outcomes: LaunchOutcome[] = [];
      for (const launch of missing) {
        outcomes.push(await this.compute(launch.token, launch.deployer, launch.pool, launch.ts, nowSec));
      }
      for (const prior of due) {
        outcomes.push(
          await this.compute(prior.token, prior.deployer, prior.pool ?? "", prior.launchedTs, nowSec, prior),
        );
      }
      await this.repos.launchOutcomes.upsertMany(outcomes);
      this.logger.debug("Launch outcomes computed", {
        fresh: missing.length,
        refreshed: due.length,
      });
    } catch (err) {
      this.background.logFailure(this.logger, "warn", "Launch outcome tick failed; next tick retries", {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.running = false;
    }
  }

  /**
   * One launch's outcome. `prior` carries the stored row on refreshes so the
   * candle scan can stay bounded: the all-time peak is max(stored peak, scan
   * window's high) and the full-history scan happens exactly once per token.
   * Three refresh rules keep a judged record from quietly rotting:
   * - the scan window is anchored at the PRIOR compute (with the 8-day floor
   *   as a minimum), so a refresh that slips late — job downtime, lag-gate
   *   stand-downs, the box's hypervisor reboots — never leaves an unscanned
   *   gap whose peak (and therefore collapse) would be missed forever;
   * - a token with no candles in the window keeps its stored last price and
   *   last-trade time instead of "forgetting" them into nulls;
   * - a stored collapse stays collapsed unless the token has actually traded
   *   since it was recorded (applyCollapseLatch).
   */
  private async compute(
    token: string,
    deployer: string,
    pool: string,
    launchedTs: number,
    nowSec: number,
    prior: {
      peakPrice: number | null;
      lastPrice: number | null;
      lastTradeTs: number | null;
      status: LaunchOutcome["status"];
      computedTs: number;
    } | null = null,
  ): Promise<LaunchOutcome> {
    const poolAddr = pool ? pool.toLowerCase() : null;
    let lastTradeTs: number | null = prior?.lastTradeTs ?? null;
    let peak: number | null = prior?.peakPrice ?? null;
    let last: number | null = prior?.lastPrice ?? null;

    if (poolAddr) {
      const pair = await this.repos.pairs.get(poolAddr);
      if (pair?.lastTs) lastTradeTs = pair.lastTs;

      // Coarse candles only — 1d survives retention forever; 1h covers a
      // young token.
      const from = prior
        ? Math.min(nowSec - 8 * 86_400, prior.computedTs - 3_600)
        : launchedTs;
      let candles = await this.repos.candles.list(poolAddr, 86_400, from, nowSec);
      if (candles.length < 2 && nowSec - launchedTs < 3 * 86_400) {
        candles = await this.repos.candles.list(poolAddr, 3_600, from, nowSec);
      }
      for (const c of candles) {
        const h = Number(c.high);
        if (Number.isFinite(h) && h > 0 && (peak === null || h > peak)) peak = h;
      }
      const tail = candles[candles.length - 1];
      if (tail) {
        const cl = Number(tail.close);
        if (Number.isFinite(cl) && cl > 0) last = cl;
      }
    }

    const listing = (await this.repos.tokenListings.getMany([token.toLowerCase()])).get(
      token.toLowerCase(),
    );
    const liquidityUsd = listing?.liquidityUsd ?? null;
    const drawdownPct =
      peak != null && peak > 0 && last != null
        ? Math.min(100, Math.max(0, (1 - last / peak) * 100))
        : null;

    const computed = launchOutcomeStatus({ nowSec, launchedTs, drawdownPct, lastTradeTs, liquidityUsd });
    return {
      token: token.toLowerCase(),
      deployer: deployer.toLowerCase(),
      pool: poolAddr,
      launchedTs,
      peakPrice: peak,
      lastPrice: last,
      drawdownPct,
      lastTradeTs,
      liquidityUsd,
      status: applyCollapseLatch({
        priorStatus: prior?.status ?? null,
        computed,
        priorLastTradeTs: prior?.lastTradeTs ?? null,
        lastTradeTs,
      }),
      computedTs: nowSec,
    };
  }
}
