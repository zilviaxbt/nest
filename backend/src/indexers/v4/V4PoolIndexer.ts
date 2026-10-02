import type { IEventHandler, ILifecycle, ILogger } from "../../interfaces";
import type { PairService } from "../../services";
import type { DecodedEvent } from "../../types";
import { normalizeV4Currency, v4FeeTier, v4SyntheticAddress } from "./v4Identity";

/**
 * V4PoolIndexer — turns PoolManager `Initialize` events into pair rows.
 *
 * The singleton is the trust boundary: a v4 log carries no other proof it
 * belongs to a real pool (any contract can emit an Initialize-shaped event
 * with an attacker-chosen PoolId), so events from contracts outside the
 * configured manager set are DROPPED — the v4 analogue of LaunchIndexer's
 * factory allowlist, and unlike v2/v3 there is no lazy chain resolution to
 * catch impostors later.
 *
 * The created pair row uses the synthetic PoolId-prefix address and stores
 * the pool's HOOKS address as `factory`, which is what feeds launchpad
 * attribution (LaunchSynthesizer.byPoolFactory) — for v4 pads the registry
 * lists hook addresses in `poolFactories`.
 */
export class V4PoolIndexer implements IEventHandler, ILifecycle {
  public readonly name = "V4PoolIndexer";
  public readonly events = ["Initialize"] as const;
  private readonly logger: ILogger;
  private readonly managers: Set<string>;

  constructor(
    private readonly pairService: PairService,
    managers: string[],
    private readonly wrappedNative: string,
    logger: ILogger,
  ) {
    this.managers = new Set(managers.map((m) => m.toLowerCase()));
    this.logger = logger.child("v4-pool-indexer");
  }

  public async start(): Promise<void> {
    this.logger.info("started", { managers: [...this.managers] });
  }

  public async stop(): Promise<void> {}

  public async handleEvent(event: DecodedEvent): Promise<void> {
    const init = this.parse(event);
    if (!init) return;
    const { poolId, currency0, currency1 } = init;
    const hooks = String(event.args.hooks ?? "").toLowerCase();
    const sqrtPriceX96 = String(event.args.sqrtPriceX96 ?? "0");
    const fee = Number(event.args.fee ?? 0);

    await this.pairService.createFromV4Initialize({
      poolId,
      token0: normalizeV4Currency(currency0, this.wrappedNative),
      token1: normalizeV4Currency(currency1, this.wrappedNative),
      hooks,
      feeTier: v4FeeTier(fee),
      sqrtPriceX96,
      block: event.block,
      ts: event.ts,
      ctx: { txHash: event.txHash, block: event.block, ts: event.ts },
    });
  }

  /**
   * Synthetic pair address of an Initialize that `handleEvent` would register
   * (manager-set emitter, well-formed PoolId and currencies), else null.
   */
  public registrableAddress(event: DecodedEvent): string | null {
    if (event.event !== "Initialize") return null;
    const init = this.parse(event);
    return init ? v4SyntheticAddress(init.poolId) : null;
  }

  /** Of these synthetic addresses, the ones that already have a pair row. */
  public knownPools(addresses: readonly string[]): Promise<Set<string>> {
    return this.pairService.knownAmong(addresses);
  }

  private parse(event: DecodedEvent): { poolId: string; currency0: string; currency1: string } | null {
    if (event.abi !== "UniswapV4PoolManager") return null;
    if (!this.managers.has(event.contract.toLowerCase())) return null;
    const poolId = String(event.args.id ?? "").toLowerCase();
    const currency0 = String(event.args.currency0 ?? "");
    const currency1 = String(event.args.currency1 ?? "");
    if (!poolId || poolId.length !== 66 || !currency0 || !currency1) return null;
    return { poolId, currency0, currency1 };
  }
}
