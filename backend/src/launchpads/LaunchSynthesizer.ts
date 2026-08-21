import type { ITransactionRepository } from "../database/repositories/explorer";
import type { IChainClient, ILaunchRepository, ILogger } from "../interfaces";
import type { PairDiscoveryContext } from "../services/PairService";
import type { Launch, Pair } from "../types";
import { byPoolFactory } from "./registry";

/**
 * Synthesizes `launches` rows for instant-pool launchpads (Pons, Party,
 * Openfair, …) from pair discovery. Those pads never emit `TokenLaunched` —
 * their launch IS the creation of a token/WETH pool from a dedicated factory —
 * so LaunchIndexer never sees them; this closes that gap.
 *
 * Invoked from PairService's new-pair seam. The entry point is synchronous and
 * everything real is fire-and-forget (mirroring how LaunchIndexer's
 * `pairService.ensure` swallows failures): a slow or failing deployer lookup
 * must never block pair resolution or the batch flush path. Failures degrade to
 * `deployer: ""` rather than losing the launch.
 *
 * Writes go through {@link ILaunchRepository.insertIfAbsent} (ON CONFLICT DO
 * NOTHING in both dialects) so a synthesized row can never clobber a richer row
 * written from a real TokenLaunched event — launches' PK is the token.
 */
export class LaunchSynthesizer {
  private readonly logger: ILogger;
  private readonly wrappedNative: string;
  /** In-flight synthesis work, so shutdown/tests can await quiescence. */
  private readonly inFlight = new Set<Promise<void>>();

  constructor(
    private readonly launches: ILaunchRepository,
    /**
     * Explorer transactions store, preferred for deployer lookup (no RPC).
     * Optional — the indexer may run without explorer history for the block.
     */
    private readonly transactions: ITransactionRepository | undefined,
    private readonly client: IChainClient,
    opts: { wrappedNative: string; disabled: boolean },
    logger: ILogger,
  ) {
    this.wrappedNative = opts.wrappedNative.toLowerCase();
    this.disabled = opts.disabled;
    this.logger = logger.child("launch-synth");
  }

  private readonly disabled: boolean;

  /**
   * Pair-discovery hook (see PairService.setOnNewPair). Synchronous by design:
   * decides eligibility, then kicks off the async insert without awaiting it.
   */
  public onPairDiscovered(pair: Pair, ctx: PairDiscoveryContext): void {
    if (this.disabled) return; // LAUNCHPAD_SYNTH_DISABLED=1
    const pad = byPoolFactory(pair.factory);
    if (!pad) return; // generic DEX factory — a pool, not a launch

    // Launch pools are token-vs-WETH; anything else (token/token, WETH/WETH)
    // is not a pad launch even if the factory matches.
    const t0 = pair.token0.toLowerCase();
    const t1 = pair.token1.toLowerCase();
    let token: string;
    if (t0 === this.wrappedNative && t1 !== this.wrappedNative) token = t1;
    else if (t1 === this.wrappedNative && t0 !== this.wrappedNative) token = t0;
    else return;

    const task = this.synthesize(token, pair, ctx)
      .catch((err) => {
        this.logger.warn("launch synthesis failed", {
          token,
          pool: pair.address,
          factory: pair.factory,
          error: err instanceof Error ? err.message : String(err),
        });
      })
      .finally(() => this.inFlight.delete(task));
    this.inFlight.add(task);
  }

  /** Await all in-flight synthesis work (tests + graceful shutdown). */
  public async whenIdle(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight]);
    }
  }

  private async synthesize(token: string, pair: Pair, ctx: PairDiscoveryContext): Promise<void> {
    const launch: Launch = {
      token,
      // Best effort — "" when the tx sender cannot be resolved. The row is
      // still a valid launch; the backfill script can repair deployers later.
      deployer: await this.resolveDeployer(ctx.txHash),
      pool: pair.address,
      pairToken: this.wrappedNative,
      // The POOL factory (distinct from NOXA's event factory) — this is what
      // the API's registry attribution keys on.
      factory: pair.factory.toLowerCase(),
      block: ctx.block,
      ts: ctx.ts,
      txHash: ctx.txHash,
      // Instant-pool pads have no launch event to read an initial buy from.
      initialBuyAmount: "0",
    };
    await this.launches.insertIfAbsent(launch);
    this.logger.debug("Launch synthesized from pool discovery", {
      token,
      pool: pair.address,
      factory: pair.factory,
    });
  }

  /**
   * Tx sender via the explorer transactions store when it has the row, else one
   * eth_getTransactionByHash through the chain client (standard withRetry
   * applies inside the client). Empty string when both fail — never throws.
   */
  private async resolveDeployer(txHash: string): Promise<string> {
    if (!txHash) return "";
    if (this.transactions) {
      try {
        const stored = await this.transactions.get(txHash.toLowerCase());
        if (stored?.from) return stored.from.toLowerCase();
      } catch {
        // explorer store unreachable — fall through to RPC
      }
    }
    if (this.client.getTransactionSender) {
      try {
        const sender = await this.client.getTransactionSender(txHash);
        if (sender) return sender.toLowerCase();
      } catch {
        // RPC failed after retries — degrade to ""
      }
    }
    return "";
  }
}
