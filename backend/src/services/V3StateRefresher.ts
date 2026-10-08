import type { Contracts } from "../chain";
import type {
  IChainClient,
  ILifecycle,
  ILogger,
  IMetaRepository,
  IPairRepository,
} from "../interfaces";
import { BackgroundWork } from "../lifecycle/BackgroundWork";
import { checkDexLiveTail, dexHeadLeadBlocks } from "../indexer/dexLivePriority";
import type { Pair } from "../types";

/**
 * How many of the deepest stored V3 pools a deep pass re-reads (never more
 * than the pool cap), and how often one runs: on the first pass and every
 * DEEP_PASS_EVERY passes after, about once a minute at the 20 s default. The
 * DeFi LP list shows 50 pools, and the gate in front of it can skip some of
 * the deepest. A deep pass reads up to 100 pools besides the recency window,
 * and its query is one more scan of the pairs table, so once a minute keeps
 * that to a fraction of the window's cost. Exported for the tests.
 */
export const DEEPEST_V3_POOLS = 100;
export const DEEP_PASS_EVERY = 3;

/**
 * Keeps Uniswap V3 pools' on-chain state fresh.
 *
 * V3 has no `Sync` event, so unlike V2 we cannot derive live reserves purely from
 * logs. Swaps keep each pool's `sqrtPriceX96` (spot price) current for free, but
 * TVL — the pool's raw token balances — changes on mints/burns/swaps we don't
 * fully replay. This service periodically re-reads `slot0` + both token balances
 * for the most-recently-active V3 pools so their price and liquidity stay
 * accurate. RPC volume is bounded by the pool cap and the shared RPC semaphore.
 * Only a pool whose state changed is written.
 *
 * Every few passes it also re-reads the deepest stored V3 pools by
 * wrapped-native reserve, the ones liquidity rankings put on top. Without
 * that, a pool outside the recency window kept balances it no longer held:
 * one that stopped trading, or one whose last swap reached the DB through gap
 * replay with that swap's old timestamp. Replay writes a V3 pool's price,
 * never its balances.
 */
export class V3StateRefresher implements ILifecycle {
  private readonly logger: ILogger;
  private running = false;
  private inFlight = false;
  private timer: NodeJS.Timeout | undefined;
  /** Passes that got past the lag checks, for the deep-pass cadence. */
  private passes = 0;
  private kick: NodeJS.Timeout | undefined;
  /** The refresh in flight, for stop() to wait on. */
  private readonly background = new BackgroundWork();

  constructor(
    private readonly pairs: IPairRepository,
    private readonly contracts: Contracts,
    private readonly intervalMs: number,
    private readonly maxPools: number,
    private readonly client: IChainClient,
    private readonly meta: IMetaRepository,
    logger: ILogger,
    /** The wrapped native token. Deep pools are ranked by their stored reserve of it. */
    private readonly wrappedNative: string,
  ) {
    this.logger = logger.child("v3-refresher");
  }

  public async start(): Promise<void> {
    this.running = true;
    this.logger.info("started", { intervalMs: this.intervalMs, maxPools: this.maxPools });
    this.background.reset();
    this.timer = setInterval(() => this.background.run(() => this.refresh()), this.intervalMs);
    // Defer first pass so boot stays responsive for the REST API.
    this.kick = setTimeout(() => this.background.run(() => this.refresh()), 10_000);
  }

  /** Resolves once the refresh in flight has stopped at its next pool. */
  public async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    if (this.kick) {
      clearTimeout(this.kick);
      this.kick = undefined;
    }
    await this.background.settle();
  }

  private async refresh(): Promise<void> {
    if (!this.running || this.inFlight) return;
    this.inFlight = true;
    try {
      // The shared sticky gate every DB or RPC job consults, not a one-off
      // look at the lag. A skip-ahead leaves the tail about 440 blocks behind,
      // under the 500 yield line, and the gate holds every gated job until the
      // tail is back to 350; a one-off look let this pass and its deep pass (a
      // table scan and up to 300 more reads) run inside that catch-up.
      const { lead, behind } = await checkDexLiveTail(this.client, this.meta);
      if (behind) {
        this.logger.debug("V3 refresh skipped — live lag high", { lag: lead });
        return;
      }
      // A head below the watermark is an endpoint behind blocks the DB already
      // reflects. Its slot0 and balances are older than the stored ones, and
      // the write below would land, because it passes the pool's own last_block.
      if (lead != null && lead < 0) {
        this.logger.debug("V3 refresh skipped — chain head behind the DEX watermark", { behind: -lead });
        return;
      }

      // The most recently active V3 pools, chosen by the store. The old choice,
      // among the newest-created pairs of any version (a bound that kept the
      // event loop free), left out every established pool once more pairs had
      // been created after it than the bound read. On production on 2026-10-07
      // all ten of the deepest official V3 pools were outside it, so their
      // balances stayed as first stored, up to 92x off.
      const recent = await this.pairs.listRecentlyActive("v3", this.maxPools);
      const deep =
        this.passes++ % DEEP_PASS_EVERY === 0
          ? await this.pairs.listDeepestByQuote("v3", this.wrappedNative, Math.min(DEEPEST_V3_POOLS, this.maxPools))
          : [];
      const pools = withoutRepeats(recent, deep);

      if (pools.length === 0) return;

      let refreshed = 0;
      let unchanged = 0;
      let stoppedBehind = false;
      for (const pool of pools) {
        if (!this.running) break;
        try {
          const [sqrt, balance0, balance1] = await Promise.all([
            this.contracts.getSqrtPriceX96(pool.address),
            this.contracts.getBalanceOf(pool.token0, pool.address),
            this.contracts.getBalanceOf(pool.token1, pool.address),
          ]);
          const sqrtPriceX96 = sqrt.toString();
          const reserve0 = balance0.toString();
          const reserve1 = balance1.toString();
          // Most of the window has not traded since the last pass, and an
          // unchanged pool costs no write.
          if (sqrtPriceX96 === pool.sqrtPriceX96 && reserve0 === pool.reserve0 && reserve1 === pool.reserve1) {
            unchanged++;
            continue;
          }
          // Each read goes to whichever endpoint answers it then, so the check
          // at the start of the pass says nothing about the endpoint behind
          // these: the breaker can go back to a lagging node mid-pass while the
          // fallback fails. Checked again before every write, after the reads
          // it would write, and a failed check writes nothing (the catch below).
          if (await this.headBehindWatermark()) {
            stoppedBehind = true;
            break;
          }
          await this.pairs.updateV3State(pool.address, sqrtPriceX96, reserve0, reserve1, pool.lastBlock, pool.lastTs);
          refreshed++;
        } catch (err) {
          this.logger.debug("V3 refresh failed for pool", {
            address: pool.address,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      this.logger.debug("V3 state refreshed", {
        refreshed,
        unchanged,
        scanned: pools.length,
        deep: deep.length,
        stoppedBehind,
      });
    } finally {
      this.inFlight = false;
    }
  }

  /** Whether the endpoint answering now is behind the DEX watermark ({@link dexHeadLeadBlocks}). */
  private async headBehindWatermark(): Promise<boolean> {
    const lead = await dexHeadLeadBlocks(this.client, this.meta);
    return lead !== null && lead < 0;
  }
}

/** `first`, then each pool of `then` that `first` does not hold, by address. */
function withoutRepeats(first: Pair[], then: Pair[]): Pair[] {
  if (then.length === 0) return first;
  const seen = new Set(first.map((p) => p.address));
  return [...first, ...then.filter((p) => !seen.has(p.address))];
}
