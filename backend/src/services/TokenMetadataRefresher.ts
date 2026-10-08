import type {
  IChainClient,
  ILifecycle,
  ILogger,
  IMetaRepository,
  ITokenRepository,
} from "../interfaces";
import { waitWhileDexLiveLagHigh } from "../indexer/dexLivePriority";
import { BackgroundWork } from "../lifecycle/BackgroundWork";
import { isFallbackTokenMetadata, type TokenMetadataService } from "./TokenMetadataService";

/** Re-resolutions per lag check (mirrors the other metadata backfill loops). */
const BATCH_SIZE = 10;
/**
 * Newest rows by first_seen_block considered per pass. first_seen_block is the
 * sighting event's block, so a fallback row first resolved by gap replay or a
 * backfill can sit below this window forever; TokenMetadataSweep covers the
 * whole table.
 */
export const METADATA_REFRESH_WINDOW = 200_000;
/** Bound one pass — the marker set is expected to be tiny (bug-era residue). */
const MAX_TOKENS_PER_PASS = 2_000;
/** First pass staggered behind the startup backfills contending for RPC. */
const FIRST_PASS_DELAY_MS = 45_000;
/**
 * Low cadence between passes. Healing bug-era rows is not urgent (they have
 * been wrong for weeks); what matters is that they converge without an
 * operator, and that a proxy upgrading into a real ERC-20 eventually heals too.
 */
const PASS_INTERVAL_MS = 6 * 60 * 60 * 1_000;

/**
 * Low-cadence re-resolver for tokens persisted with FALLBACK metadata.
 *
 * During the bug era, a transient RPC failure at first sight persisted the
 * fallback record (decimals 18, address-derived symbol/name) forever — a
 * 6-decimal token was then mispriced by 10^12 with no healing, because
 * TokenMetadataService.ensure returns early for any persisted row. Those rows
 * carry a cheap marker (see {@link isFallbackTokenMetadata}), so each pass
 * re-reads their metadata on-chain and upserts the truth.
 *
 * Rows whose contracts genuinely revert re-persist the same documented
 * fallback; they are remembered in-memory and skipped on later passes so the
 * loop's steady-state RPC cost trends to zero. Transport failures leave the
 * row untouched for the next pass.
 *
 * KNOWN LIMITS: only the newest {@link METADATA_REFRESH_WINDOW} rows are
 * considered, and rows where only decimals() failed (real symbol/name,
 * decimals defaulted to 18) carry no marker. TokenMetadataSweep, opt-in,
 * re-reads both across the whole table.
 */
export class TokenMetadataRefresher implements ILifecycle {
  private readonly logger: ILogger;
  /**
   * Cancellation flag, not a started flag — starts true so `run()` is a
   * self-contained pass under test (mirrors FeeTierBackfiller).
   */
  private running = true;
  private inFlight = false;
  private timer: NodeJS.Timeout | undefined;
  private firstPass: NodeJS.Timeout | undefined;
  /** The pass, for stop() to wait on. */
  private readonly background = new BackgroundWork();
  /** Addresses that re-resolved to the same fallback (deterministic revert). */
  private readonly permanentFallback = new Set<string>();

  constructor(
    private readonly tokens: ITokenRepository,
    private readonly tokenMetadata: TokenMetadataService,
    private readonly client: IChainClient,
    private readonly meta: IMetaRepository,
    logger: ILogger,
  ) {
    this.logger = logger.child("token-metadata-refresh");
  }

  public async start(): Promise<void> {
    this.running = true;
    this.background.reset();
    this.timer = setInterval(() => this.background.run(() => this.run()), PASS_INTERVAL_MS);
    this.timer.unref?.();
    this.firstPass = setTimeout(() => this.background.run(() => this.run()), FIRST_PASS_DELAY_MS);
    this.firstPass.unref?.();
  }

  /** Resolves once the pass has stopped at its next batch. */
  public async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    if (this.firstPass) {
      clearTimeout(this.firstPass);
      this.firstPass = undefined;
    }
    await this.background.settle();
  }

  /** One re-resolution pass. Public so it can be driven directly under test. */
  public async run(): Promise<void> {
    if (!this.running || this.inFlight) return;
    // (running starts true; stop() clears it to abandon a pass mid-flight.)
    this.inFlight = true;
    try {
      const marked = (await this.tokens.list(METADATA_REFRESH_WINDOW))
        .filter((t) => isFallbackTokenMetadata(t))
        .filter((t) => !this.permanentFallback.has(t.address))
        .slice(0, MAX_TOKENS_PER_PASS);
      if (marked.length === 0) {
        this.logger.debug("No fallback-metadata tokens to re-resolve");
        return;
      }

      this.logger.info("Re-resolving fallback token metadata", { count: marked.length });
      let healed = 0;
      let reverted = 0;
      for (let i = 0; i < marked.length; i += BATCH_SIZE) {
        if (!this.running) break;
        const ok = await waitWhileDexLiveLagHigh(
          () => this.running,
          this.client,
          this.meta,
          this.logger,
          5_000,
          "Token metadata re-resolve",
          (ms) => this.background.sleep(ms),
        );
        if (!ok) break;

        const batch = marked.slice(i, i + BATCH_SIZE);
        await Promise.all(
          batch.map(async (token) => {
            try {
              const updated = await this.tokenMetadata.refresh(token);
              if (isFallbackTokenMetadata(updated)) {
                // The contract still will not answer — that is its permanent
                // shape, not a pending heal. Stop re-asking every pass.
                this.permanentFallback.add(token.address);
                reverted++;
              } else {
                healed++;
                this.logger.info("Healed fallback token metadata", {
                  address: token.address,
                  symbol: updated.symbol,
                  decimals: updated.decimals,
                });
              }
            } catch (err) {
              // Transport failure — leave the row for the next pass.
              this.logger.debug("Token metadata re-resolve failed; will retry next pass", {
                address: token.address,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          }),
        );
      }
      this.logger.info("Fallback token metadata pass complete", {
        scanned: marked.length,
        healed,
        permanentFallback: reverted,
      });
    } finally {
      this.inFlight = false;
    }
  }
}
