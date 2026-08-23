import type { IEventHandler, ILaunchRepository, ILifecycle, ILogger } from "../../interfaces";
import type { DecodedEvent, Launch } from "../../types";
import { normalizeV4Currency, v4SyntheticAddress } from "./v4Identity";

/**
 * PoolsTradeLaunchIndexer — turns pools.trade's `TokenLaunched` events into
 * `launches` rows.
 *
 * pools.trade pools are hookless v4, so LaunchSynthesizer's hook-keyed
 * attribution can never claim them. Their launchpad contracts announce every
 * launch with poolId + the full PoolKey instead — the launches row joins the
 * v4 pair via the PoolId's synthetic address, no pair resolution needed (the
 * same tx's Initialize creates the pair row through V4PoolIndexer; the
 * LogPoller pre-passes Initialize, and cross-batch ordering is irrelevant
 * because this row only references the address).
 *
 * The event NAME collides with NOXA's TokenLaunched; the dispatcher fans by
 * name, so this handler must (and does) filter by ABI + its own contract
 * allowlist — exactly as LaunchIndexer filters by its factory set.
 */
export class PoolsTradeLaunchIndexer implements IEventHandler, ILifecycle {
  public readonly name = "PoolsTradeLaunchIndexer";
  public readonly events = ["TokenLaunched"] as const;
  private readonly logger: ILogger;
  private readonly factories: Set<string>;

  constructor(
    private readonly launches: ILaunchRepository,
    factories: readonly string[],
    private readonly wrappedNative: string,
    logger: ILogger,
  ) {
    this.factories = new Set(factories.map((f) => f.toLowerCase()));
    this.logger = logger.child("poolstrade-launch-indexer");
  }

  public async start(): Promise<void> {
    this.logger.info("started", { factories: [...this.factories] });
  }

  public async stop(): Promise<void> {}

  public async handleEvent(event: DecodedEvent): Promise<void> {
    if (event.abi !== "PoolsTradeLaunchpad") return;
    if (!this.factories.has(event.contract.toLowerCase())) return;

    const poolId = String(event.args.poolId ?? "").toLowerCase();
    const token = String(event.args.token ?? "").toLowerCase();
    const creator = String(event.args.creator ?? "").toLowerCase();
    if (!token || poolId.length !== 66) return;

    // PoolKey.currency0 is the quote side (native ETH on this pad) — store
    // it wrapped so graduation/pricing orient exactly like every other pad.
    const key = event.args.key as { currency0?: unknown } | undefined;
    const pairToken = normalizeV4Currency(
      String(key?.currency0 ?? "0x0000000000000000000000000000000000000000"),
      this.wrappedNative,
    );

    const launch: Launch = {
      token,
      deployer: creator,
      pool: v4SyntheticAddress(poolId),
      pairToken,
      factory: event.contract.toLowerCase(),
      block: event.block,
      ts: event.ts,
      txHash: event.txHash,
      initialBuyAmount: "0",
    };
    await this.launches.upsert(launch);
    this.logger.debug("pools.trade launch indexed", { token, pool: launch.pool });
  }
}
