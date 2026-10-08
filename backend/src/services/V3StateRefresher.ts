import type { Contracts } from "../chain";
import type {
  IChainClient,
  ILifecycle,
  ILogger,
  IMetaRepository,
  IPairRepository,
} from "../interfaces";
import { dexLiveLagBlocks, DEX_LIVE_LAG_YIELD_BLOCKS } from "../indexer/dexLivePriority";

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
 * A pool outside the window whose liquidity moves without a swap keeps its
 * stored balances until its next swap brings it back in.
 */
export class V3StateRefresher implements ILifecycle {
  private readonly logger: ILogger;
  private running = false;
  private inFlight = false;
  private timer: NodeJS.Timeout | undefined;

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
    this.timer = setInterval(() => void this.refresh(), this.intervalMs);
    // Defer first pass so boot stays responsive for the REST API.
    setTimeout(() => void this.refresh(), 10_000);
  }

  public async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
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

      // The most recently active V3 pools, chosen by the store. The old choice,
      // among the newest-created pairs of any version (a bound that kept the
      // event loop free), left out every established pool once more pairs had
      // been created after it than the bound read. On production on 2026-10-07
      // all ten of the deepest official V3 pools were outside it, so their
      // balances stayed as first stored, up to 92x off.
      const pools = await this.pairs.listRecentlyActive("v3", this.maxPools);

      if (pools.length === 0) return;

      let refreshed = 0;
      let unchanged = 0;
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
          await this.pairs.updateV3State(pool.address, sqrtPriceX96, reserve0, reserve1, pool.lastBlock, pool.lastTs);
          refreshed++;
        } catch (err) {
          this.logger.debug("V3 refresh failed for pool", {
            address: pool.address,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      this.logger.debug("V3 state refreshed", { refreshed, unchanged, scanned: pools.length });
    } finally {
      this.inFlight = false;
    }
  }
}
