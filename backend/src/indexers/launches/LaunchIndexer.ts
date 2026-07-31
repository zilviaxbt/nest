import type { IEventHandler, ILaunchRepository, ILifecycle, ILogger } from "../../interfaces";
import type { PairService } from "../../services";
import type { DecodedEvent, Launch } from "../../types";

/**
 * LaunchIndexer — persists launchpad launches discovered via `TokenLaunched`.
 *
 * The emitting contract is the launch factory. We only accept events from the
 * configured factory (when set) so unrelated contracts reusing the same event
 * signature can't inject fake launches. For each launch we also `ensure` the pool
 * pair so its reserves/metadata are available for pricing + graduation progress.
 */
export class LaunchIndexer implements IEventHandler, ILifecycle {
  public readonly name = "LaunchIndexer";
  public readonly events = ["TokenLaunched"] as const;
  private readonly logger: ILogger;
  private readonly factories: Set<string>;

  constructor(
    private readonly launches: ILaunchRepository,
    private readonly pairService: PairService,
    factories: string[],
    logger: ILogger,
  ) {
    this.factories = new Set(factories.map((f) => f.toLowerCase()));
    this.logger = logger.child("launch-indexer");
  }

  public async start(): Promise<void> {
    this.logger.info("started", {
      events: this.events,
      factories: this.factories.size ? [...this.factories] : "(any)",
    });
  }

  public async stop(): Promise<void> {}

  public async handleEvent(event: DecodedEvent): Promise<void> {
    // Ignore look-alike events from other contracts when factories are configured.
    if (this.factories.size && !this.factories.has(event.contract.toLowerCase())) return;

    const token = String(event.args.token ?? "").toLowerCase();
    const deployer = String(event.args.deployer ?? "").toLowerCase();
    const pool = String(event.args.pool ?? "").toLowerCase();
    const pairToken = String(event.args.pairToken ?? "").toLowerCase();
    if (!token || !pool) return;

    // Resolve the pool pair (reserves + both tokens' metadata) so the launch is
    // immediately priceable and its graduation progress can be computed.
    await this.pairService.ensure(pool, event.block, event.ts).catch(() => undefined);

    const launch: Launch = {
      token,
      deployer,
      pool,
      pairToken,
      factory: event.contract.toLowerCase(),
      block: event.block,
      ts: event.ts,
      txHash: event.txHash,
      initialBuyAmount: String(event.args.initialBuyAmount ?? "0"),
    };
    await this.launches.upsert(launch);
    this.logger.debug("Launch indexed", { token, pool });
  }
}
