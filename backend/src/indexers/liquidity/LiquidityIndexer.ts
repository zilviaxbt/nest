import type { IEventHandler, ILifecycle, ILogger, IPairRepository } from "../../interfaces";
import type { PairService } from "../../services";
import type { DecodedEvent } from "../../types";

/**
 * LiquidityIndexer — keeps each pair's reserves current.
 *
 * `Sync` is the authoritative source of reserves (emitted after every Swap, Mint
 * and Burn), so we update reserves from it. `Mint`/`Burn` are also observed to
 * ensure lazy pair discovery, but reserve state always comes from `Sync`.
 *
 * Reserves are the foundation of all pricing: token prices, liquidity and the
 * native/USD rate are all derived from them.
 */
export class LiquidityIndexer implements IEventHandler, ILifecycle {
  public readonly name = "LiquidityIndexer";
  public readonly events = ["Sync", "Mint", "Burn"] as const;
  private readonly logger: ILogger;

  constructor(
    private readonly pairService: PairService,
    private readonly pairs: IPairRepository,
    logger: ILogger,
  ) {
    this.logger = logger.child("liquidity-indexer");
  }

  public async start(): Promise<void> {
    this.logger.info("started", { events: this.events });
  }

  public async stop(): Promise<void> {}

  public async handleEvent(event: DecodedEvent): Promise<void> {
    const pair = await this.pairService.ensure(event.contract, event.block, event.ts);
    if (!pair) return;

    if (event.event === "Sync") {
      const reserve0 = String(event.args.reserve0 ?? "0");
      const reserve1 = String(event.args.reserve1 ?? "0");
      await this.pairs.updateReserves(pair.address, reserve0, reserve1, event.block, event.ts);
    }
    // Mint/Burn carry no reserve totals; the paired Sync updates state.
  }
}
