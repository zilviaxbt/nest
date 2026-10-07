import type { Contracts } from "../chain";
import type {
  IBackfillTracker,
  IChainClient,
  ILifecycle,
  ILogger,
  IMetaRepository,
  ITokenRepository,
} from "../interfaces";
import { waitWhileDexLiveLagHigh } from "../indexer/dexLivePriority";
import { BackgroundWork } from "../lifecycle/BackgroundWork";
import type { DexscreenerLogoService } from "./DexscreenerLogoService";
import { LogoResolver } from "./LogoResolver";

/**
 * Backfills token logos: on-chain `logo()` first, optional DexScreener fallback.
 * Runs in the background on startup so it never delays boot.
 */
export class LogoBackfiller implements ILifecycle {
  private readonly logger: ILogger;
  private readonly resolver: LogoResolver;
  private running = false;
  private kick: NodeJS.Timeout | undefined;
  /** The pass, for stop() to wait on. */
  private readonly background = new BackgroundWork();

  constructor(
    private readonly tokens: ITokenRepository,
    contracts: Contracts,
    dexscreener: DexscreenerLogoService | null,
    private readonly client: IChainClient,
    private readonly meta: IMetaRepository,
    logger: ILogger,
    private readonly tracker?: IBackfillTracker,
  ) {
    this.resolver = new LogoResolver(contracts, dexscreener);
    this.logger = logger.child("logo-backfill");
  }

  public async start(): Promise<void> {
    this.running = true;
    this.background.reset();
    // Defer — logo RPC fan-out must not compete with API bind.
    this.kick = setTimeout(() => this.background.run(() => this.run()), 15_000);
  }

  /** Resolves once the pass has stopped at its next batch. */
  public async stop(): Promise<void> {
    this.running = false;
    if (this.kick) {
      clearTimeout(this.kick);
      this.kick = undefined;
    }
    await this.background.settle();
  }

  private async run(): Promise<void> {
    const missing = await this.tokens.listUncheckedLogos(100_000);
    if (missing.length === 0) {
      this.tracker?.markComplete("logo-onchain", "All logos checked");
      this.logger.debug("No tokens need on-chain logo backfill");
      return;
    }

    this.tracker?.start("logo-onchain", missing.length, "Resolving on-chain logo()");

    this.logger.info("Backfilling token logos", { count: missing.length });
    let filled = 0;
    const concurrency = 16;
    for (let i = 0; i < missing.length; i += concurrency) {
      if (!this.running) break;
      const ok = await waitWhileDexLiveLagHigh(
        () => this.running,
        this.client,
        this.meta,
        this.logger,
        5_000,
        "Logo backfill",
        (ms) => this.background.sleep(ms),
      );
      if (!ok) break;
      const batch = missing.slice(i, i + concurrency);
      await Promise.all(
        batch.map(async (token) => {
          try {
            const logoUrl = await this.resolver.resolve(token.address);
            await this.tokens.updateLogo(token.address, logoUrl);
            if (logoUrl) filled++;
          } catch (err) {
            await this.tokens.updateLogo(token.address, "");
            this.logger.debug("Logo backfill failed for token", {
              address: token.address,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }),
      );
      const scanned = Math.min(i + concurrency, missing.length);
      this.tracker?.update("logo-onchain", {
        current: scanned,
        progressPercent: (scanned / missing.length) * 100,
        detail: `${filled} found · ${scanned}/${missing.length} scanned`,
      });
    }
    this.tracker?.complete("logo-onchain", `${filled} logos resolved`);
  }
}
