import type { Contracts } from "../chain";
import type {
  IChainClient,
  ILifecycle,
  ILogger,
  IMetaRepository,
  IPairRepository,
} from "../interfaces";
import { dexLiveLagBlocks, DEX_LIVE_LAG_YIELD_BLOCKS } from "../indexer/dexLivePriority";
import { BackgroundWork } from "../lifecycle/BackgroundWork";

/**
 * Keeps Uniswap V3 pools' on-chain state fresh.
 *
 * V3 has no `Sync` event, so unlike V2 we cannot derive live reserves purely from
 * logs. Swaps keep each pool's `sqrtPriceX96` (spot price) current for free, but
 * TVL — the pool's raw token balances — changes on mints/burns/swaps we don't
 * fully replay. This service periodically re-reads `slot0` + both token balances
 * for the most-recently-active V3 pools so their price and liquidity stay
 * accurate. RPC volume is bounded by the pool cap and the shared RPC semaphore.
 */
export class V3StateRefresher implements ILifecycle {
  private readonly logger: ILogger;
  private running = false;
  private inFlight = false;
  private timer: NodeJS.Timeout | undefined;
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
      const lag = await dexLiveLagBlocks(this.client, this.meta);
      if (lag != null && lag > DEX_LIVE_LAG_YIELD_BLOCKS) {
        this.logger.debug("V3 refresh skipped — live lag high", { lag });
        return;
      }

      // Bound the scan — loading every pair then filtering pegged the event loop.
      const pools = (await this.pairs.list(Math.max(this.maxPools * 20, 2_000)))
        .filter((p) => p.version === "v3")
        .sort((a, b) => b.lastTs - a.lastTs)
        .slice(0, this.maxPools);

      if (pools.length === 0) return;

      let refreshed = 0;
      for (const pool of pools) {
        if (!this.running) break;
        try {
          const [sqrtPriceX96, reserve0, reserve1] = await Promise.all([
            this.contracts.getSqrtPriceX96(pool.address),
            this.contracts.getBalanceOf(pool.token0, pool.address),
            this.contracts.getBalanceOf(pool.token1, pool.address),
          ]);
          await this.pairs.updateV3State(
            pool.address,
            sqrtPriceX96.toString(),
            reserve0.toString(),
            reserve1.toString(),
            pool.lastBlock,
            pool.lastTs,
          );
          refreshed++;
        } catch (err) {
          this.logger.debug("V3 refresh failed for pool", {
            address: pool.address,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      this.logger.debug("V3 state refreshed", { refreshed, scanned: pools.length });
    } finally {
      this.inFlight = false;
    }
  }
}
