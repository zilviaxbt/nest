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

export const SUPPLY_BACKFILL_WINDOW = 100_000;

/**
 * Boot-time backfill of ERC-20 `totalSupply` for tokens that were indexed before
 * supply was tracked (or whose supply read previously failed). Total supply is
 * required to compute market cap / FDV.
 *
 * Runs in the background on startup so it never delays boot. Concurrency is bound
 * by the shared RPC client's semaphore.
 *
 * Reads only the newest {@link SUPPLY_BACKFILL_WINDOW} rows by first_seen_block,
 * the block of the sighting event: a zero-supply row first resolved by gap
 * replay or a backfill carries a historical block and is never re-read here.
 * TokenMetadataSweep covers the whole table.
 */
export class SupplyBackfiller implements ILifecycle {
  private readonly logger: ILogger;
  private running = false;
  private kick: NodeJS.Timeout | undefined;
  /** The pass, for stop() to wait on. */
  private readonly background = new BackgroundWork();

  constructor(
    private readonly tokens: ITokenRepository,
    private readonly contracts: Contracts,
    private readonly client: IChainClient,
    private readonly meta: IMetaRepository,
    logger: ILogger,
    private readonly tracker?: IBackfillTracker,
  ) {
    this.logger = logger.child("supply-backfill");
  }

  public async start(): Promise<void> {
    this.running = true;
    this.background.reset();
    this.kick = setTimeout(() => this.background.run(() => this.run()), 20_000);
  }

  /** Resolves once the pass has stopped at its next token. */
  public async stop(): Promise<void> {
    this.running = false;
    if (this.kick) {
      clearTimeout(this.kick);
      this.kick = undefined;
    }
    await this.background.settle();
  }

  private async run(): Promise<void> {
    const missing = (await this.tokens.list(SUPPLY_BACKFILL_WINDOW)).filter(
      (t) => !t.totalSupply || t.totalSupply === "0",
    );
    if (missing.length === 0) {
      this.tracker?.markComplete("supply", "All tokens have supply");
      this.logger.debug("No tokens need supply backfill");
      return;
    }

    this.tracker?.start("supply", missing.length, "Reading totalSupply() on-chain");
    this.logger.info("Backfilling token total supply", { count: missing.length });
    let filled = 0;
    for (let i = 0; i < missing.length; i++) {
      const token = missing[i];
      if (!this.running) break;
      const ok = await waitWhileDexLiveLagHigh(
        () => this.running,
        this.client,
        this.meta,
        this.logger,
        5_000,
        "Supply backfill",
        (ms) => this.background.sleep(ms),
      );
      if (!ok) break;
      try {
        const totalSupply = await this.contracts.getTotalSupply(token.address);
        if (totalSupply !== "0") {
          await this.tokens.upsert({ ...token, totalSupply });
          filled++;
        }
      } catch (err) {
        this.logger.debug("Supply backfill failed for token", {
          address: token.address,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      this.tracker?.update("supply", {
        current: i + 1,
        progressPercent: ((i + 1) / missing.length) * 100,
        detail: `${filled}/${missing.length} filled`,
      });
    }
    this.tracker?.complete("supply", `${filled} tokens updated`);
  }
}
