import type { IEventHandler, ILifecycle, ILogger } from "../../interfaces";
import type { PairService } from "../../services";
import type { DecodedEvent } from "../../types";

/**
 * PairIndexer — persists trading pairs discovered via `PairCreated`.
 *
 * The emitting contract is the factory; the event carries token0, token1 and the
 * new pair address. We hand it to PairService, which also resolves both tokens'
 * metadata from chain.
 */
export class PairIndexer implements IEventHandler, ILifecycle {
  public readonly name = "PairIndexer";
  public readonly events = ["PairCreated"] as const;
  private readonly logger: ILogger;

  constructor(
    private readonly pairService: PairService,
    logger: ILogger,
  ) {
    this.logger = logger.child("pair-indexer");
  }

  public async start(): Promise<void> {
    this.logger.info("started", { events: this.events });
  }

  public async stop(): Promise<void> {}

  public async handleEvent(event: DecodedEvent): Promise<void> {
    const token0 = String(event.args.token0 ?? "");
    const token1 = String(event.args.token1 ?? "");
    const pair = String(event.args.pair ?? "");
    if (!pair || !token0 || !token1) return;

    // The factory is the contract that emitted PairCreated. The event's tx is
    // the pair's creation tx — passed along so launch synthesis can attribute
    // the deployer for launchpad pools.
    await this.pairService.createFromEvent(pair, token0, token1, event.contract, event.block, event.ts, {
      txHash: event.txHash,
      block: event.block,
      ts: event.ts,
    });
  }
}
