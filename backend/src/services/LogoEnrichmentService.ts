import type {
  IBackfillTracker,
  IChainClient,
  ILogger,
  IMetaRepository,
  ITokenRepository,
} from "../interfaces";
import { waitWhileDexLiveLagHigh } from "../indexer/dexLivePriority";
import type { DexscreenerLogoService } from "./DexscreenerLogoService";

/**
 * On-demand logo enrichment for API responses. When a token has no stored logo,
 * tries DexScreener, persists the result, and returns it on the next read.
 */
export class LogoEnrichmentService {
  private readonly logger: ILogger;
  private running = false;
  private client: IChainClient | null = null;
  private meta: IMetaRepository | null = null;

  constructor(
    private readonly tokens: ITokenRepository,
    private readonly dexscreener: DexscreenerLogoService,
    logger: ILogger,
    private readonly tracker?: IBackfillTracker,
  ) {
    this.logger = logger.child("logo-enrich");
  }

  /** Fetch DexScreener logos for tokens missing a stored URL; persist hits. */
  public async enrich(addresses: string[]): Promise<void> {
    if (!this.dexscreener.enabled || addresses.length === 0) return;

    const unique = [...new Set(addresses.map((a) => a.toLowerCase()))];
    const need: string[] = [];
    for (const addr of unique) {
      const logo = (await this.tokens.get(addr))?.logoUrl?.trim();
      if (!logo) need.push(addr);
    }
    if (need.length === 0) return;

    const found = await this.dexscreener.fetchLogos(need, 12);
    for (const [addr, url] of found) {
      await this.tokens.updateLogo(addr, url);
    }
    if (found.size > 0) {
      this.logger.debug("Enriched logos on demand", { requested: need.length, found: found.size });
    }
  }

  public async logoUrl(address: string): Promise<string | null> {
    const url = (await this.tokens.get(address.toLowerCase()))?.logoUrl?.trim();
    return url || null;
  }

  /**
   * Batch form of `logoUrl` — one read for the whole set instead of one per
   * address. Keys are lowercased addresses; an address with no token row or no
   * stored URL is absent from the map (same meaning as `logoUrl` returning null).
   */
  public async logoUrls(addresses: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (addresses.length === 0) return out;
    const unique = [...new Set(addresses.map((a) => a.toLowerCase()))];
    for (const [addr, token] of await this.tokens.getMany(unique)) {
      const url = token.logoUrl?.trim();
      if (url) out.set(addr.toLowerCase(), url);
    }
    return out;
  }

  /** Background pass for tokens previously marked with no on-chain logo. */
  public startBackgroundBackfill(client: IChainClient, meta: IMetaRepository): void {
    if (!this.dexscreener.enabled || this.running) return;
    this.client = client;
    this.meta = meta;
    this.running = true;
    // Defer so REST can bind; also avoids competing with boot-time SQL.
    setTimeout(() => void this.runBackgroundBackfill(), 30_000);
  }

  private async runBackgroundBackfill(): Promise<void> {
    const batchSize = 200;
    let filled = 0;
    let scanned = 0;
    // Tokens DexScreener already missed this process — without this, ≥batchSize
    // empty logos with no image cause an infinite hammer of the same batch.
    const attempted = new Set<string>();

    try {
      while (this.running) {
        if (this.client && this.meta) {
          const ok = await waitWhileDexLiveLagHigh(
            () => this.running,
            this.client,
            this.meta,
            this.logger,
            5_000,
            "DexScreener logo backfill",
          );
          if (!ok) break;
        }

        const batch = (await this.tokens.listEmptyLogos(batchSize * 4))
          .filter((t) => !attempted.has(t.address.toLowerCase()))
          .slice(0, batchSize);
        if (batch.length === 0) break;

        if (scanned === 0) {
          this.tracker?.start("logo-dexscreener", null, "Fetching DexScreener logos");
        }

        const found = await this.dexscreener.fetchLogos(
          batch.map((t) => t.address),
          8,
        );
        scanned += batch.length;
        for (const token of batch) {
          const key = token.address.toLowerCase();
          attempted.add(key);
          const url = found.get(key);
          if (url) {
            await this.tokens.updateLogo(token.address, url);
            filled++;
          }
        }

        this.tracker?.update("logo-dexscreener", {
          current: scanned,
          detail: `${filled} found · ${scanned} scanned`,
        });

        // Yield to Express between network batches.
        await new Promise<void>((r) => setTimeout(r, 50));
      }
      if (scanned > 0) {
        this.tracker?.complete("logo-dexscreener", `${filled} logos from DexScreener`);
        this.logger.info("DexScreener logo background backfill complete", { filled, scanned });
      } else {
        this.tracker?.markComplete("logo-dexscreener", "No empty logos to fill");
      }
    } catch (err) {
      this.tracker?.fail("logo-dexscreener", err instanceof Error ? err.message : String(err));
      this.logger.warn("DexScreener logo background backfill failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.running = false;
    }
  }
}
