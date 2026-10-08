import type {
  IBackfillTracker,
  ILogger,
  ITokenRepository,
} from "../interfaces";
import { BackgroundWork } from "../lifecycle/BackgroundWork";
import type { DexscreenerLogoService } from "./DexscreenerLogoService";

/**
 * DexScreener logo enrichment: an on-demand path for API responses and a
 * background sweep for the backlog.
 *
 * 2026-08-21 rework (16% listed-token coverage post-migration):
 *  - NO live-lag gate. This worker consumes DexScreener HTTPS + single-row DB
 *    writes, not our chain RPC — the old `waitWhileDexLiveLagHigh` gate spent
 *    an RPC call every 5s to yield to traffic it never competed with, and on
 *    a busy box starved the sweep to ~35s of runtime per ten minutes. Pacing
 *    lives where the constraint lives: DexscreenerLogoService caps itself at
 *    ~4 requests/second against the public API's ~300/min limit.
 *  - PERSISTENT negative cache. A definitive "no logo" is stamped in
 *    `tokens.logo_checked_at` and re-checked only after RECHECK_SEC. The old
 *    in-memory attempted set forgot every miss on restart, so each process
 *    life re-ground the same junk tokens before reaching untried ones.
 *    Transient failures (429/5xx/timeout) are NOT stamped — they stay
 *    eligible and are only skipped for the rest of this process.
 *  - IMMORTAL loop. Draining the backlog used to flip `running` off forever,
 *    so tokens listed after that moment never got enriched until the next
 *    restart. Now a drained sweep sleeps IDLE_SLEEP_MS and looks again.
 *
 * 2026-08-22 rework (89 of the top-100 volume pairs unchecked):
 *  - PRIORITY LANE. The sweep ground newest-first, so the oldest tokens —
 *    WETH itself, the established names every surface shows — queued behind
 *    ~78k never-traded mints. Each batch now drains tokens that actually
 *    have 24h pair volume (best volume first) before touching the
 *    newest-first backlog.
 *  - ON-DEMAND enrich is actually wired (ApiServer fires it for addresses it
 *    served without a logo) and respects the negative cache, so API traffic
 *    can't re-grind definitive misses.
 */

/** Re-check a definitive DexScreener miss after a week — logos do get added. */
const RECHECK_SEC = 7 * 24 * 3600;
/** Backlog drained: how long to sleep before looking for newly listed tokens. */
const IDLE_SLEEP_MS = 10 * 60_000;
/** Progress log cadence (scanned tokens) — visibility was part of the outage. */
const LOG_EVERY = 2_000;

/** Per-call cap for the on-demand path — a 1000-row API response must not
 * commandeer the DexScreener budget; the sweep's priority lane catches the
 * rest within minutes. */
const ON_DEMAND_MAX = 48;

export class LogoEnrichmentService {
  private readonly logger: ILogger;
  private running = false;
  /** The sweep loop, for stopBackgroundBackfill() to wait on. */
  private readonly background = new BackgroundWork();
  private kick: NodeJS.Timeout | undefined;
  /** Addresses an on-demand fetch is already in flight for. */
  private readonly inflightOnDemand = new Set<string>();

  constructor(
    private readonly tokens: ITokenRepository,
    private readonly dexscreener: DexscreenerLogoService,
    logger: ILogger,
    private readonly tracker?: IBackfillTracker,
  ) {
    this.logger = logger.child("logo-enrich");
  }

  /**
   * Fetch DexScreener logos for tokens missing a stored URL; persist hits.
   * Respects the persistent negative cache (a definitive miss inside
   * RECHECK_SEC is skipped) and dedupes against in-flight requests, so the
   * API paths can fire this on every response without re-grinding misses.
   */
  public async enrich(addresses: string[]): Promise<void> {
    if (!this.dexscreener.enabled || addresses.length === 0) return;

    const unique = [...new Set(addresses.map((a) => a.toLowerCase()))].filter(
      (a) => !this.inflightOnDemand.has(a),
    );
    if (unique.length === 0) return;

    const cutoff = Math.floor(Date.now() / 1000) - RECHECK_SEC;
    const need = (await this.tokens.filterLogoEligible(unique, cutoff)).slice(
      0,
      ON_DEMAND_MAX,
    );
    if (need.length === 0) return;

    for (const addr of need) this.inflightOnDemand.add(addr);
    try {
      const { found, definitiveMisses } = await this.dexscreener.fetchLogosDetailed(need, 12);
      for (const [addr, url] of found) {
        await this.tokens.updateLogo(addr, url);
      }
      const checked = [...found.keys(), ...definitiveMisses];
      if (checked.length > 0) {
        await this.tokens.markLogoChecked(checked, Math.floor(Date.now() / 1000));
      }
      if (found.size > 0) {
        this.logger.debug("Enriched logos on demand", { requested: need.length, found: found.size });
      }
    } finally {
      for (const addr of need) this.inflightOnDemand.delete(addr);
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

  /** Start the background sweep (indexer role). Idempotent. */
  public startBackgroundBackfill(): void {
    if (!this.dexscreener.enabled || this.running) return;
    this.running = true;
    this.background.reset();
    // Defer so REST can bind; also avoids competing with boot-time SQL.
    this.kick = setTimeout(() => this.background.run(() => this.runBackgroundBackfill()), 30_000);
  }

  /** Signal the sweep to end before its next DexScreener sub-batch. */
  public stop(): void {
    this.running = false;
    if (this.kick) {
      clearTimeout(this.kick);
      this.kick = undefined;
    }
  }

  /** stop(), then wait for the sweep to write what it fetched (Application's shutdown). */
  public async stopBackgroundBackfill(): Promise<void> {
    this.stop();
    await this.background.settle();
  }

  /**
   * One sweep over the current backlog. Returns "drained" when nothing was
   * eligible, "worked" otherwise. Exposed for tests — the immortal loop in
   * runBackgroundBackfill is just this plus sleeps.
   */
  public async backfillPass(): Promise<"drained" | "worked"> {
    const batchSize = 200;
    let filled = 0;
    let scanned = 0;
    let lastLogAt = 0;
    /** Transient (429/timeout) addresses — skipped for THIS pass only. */
    const transient = new Set<string>();

    while (this.running || scanned === 0) {
      const cutoff = Math.floor(Date.now() / 1000) - RECHECK_SEC;
      // Priority lane first: tokens with real 24h volume are what every
      // surface renders — they must never queue behind never-traded mints.
      let batch = (await this.tokens.listEmptyLogosByVolume(batchSize * 4, cutoff))
        .filter((t) => !transient.has(t.address.toLowerCase()))
        .slice(0, batchSize);
      if (batch.length === 0) {
        batch = (await this.tokens.listEmptyLogos(batchSize * 4, cutoff))
          .filter((t) => !transient.has(t.address.toLowerCase()))
          .slice(0, batchSize);
      }
      if (batch.length === 0) break;

      if (scanned === 0) {
        this.tracker?.start("logo-dexscreener", null, "Fetching DexScreener logos");
      }

      // A batch is 25 paced sub-batches (~48 s), so a stop ends it at the
      // sub-batch in flight; what was answered is still written below, and
      // the rest stays eligible.
      const { found, definitiveMisses } = await this.dexscreener.fetchLogosDetailed(
        batch.map((t) => t.address),
        8,
        { stopped: () => !this.running, sleep: (ms) => this.background.sleep(ms) },
      );
      scanned += batch.length;

      const checked: string[] = [];
      for (const token of batch) {
        const key = token.address.toLowerCase();
        const url = found.get(key);
        if (url) {
          await this.tokens.updateLogo(token.address, url);
          checked.push(key);
          filled++;
        } else if (definitiveMisses.has(key)) {
          checked.push(key);
        } else if (this.running) {
          // Once stopping, an unanswered token was most likely never asked;
          // the pass ends here either way, and the next boot asks it.
          transient.add(key);
        }
      }
      if (checked.length > 0) {
        await this.tokens.markLogoChecked(checked, Math.floor(Date.now() / 1000));
      }

      this.tracker?.update("logo-dexscreener", {
        current: scanned,
        detail: `${filled} found · ${scanned} scanned`,
      });
      if (scanned - lastLogAt >= LOG_EVERY) {
        lastLogAt = scanned;
        this.logger.info("DexScreener logo sweep progress", {
          filled,
          scanned,
          transientSkips: transient.size,
        });
      }

      if (!this.running) break;
      // Yield to Express between network batches (network pacing lives in
      // DexscreenerLogoService).
      await new Promise<void>((r) => setTimeout(r, 50));
    }

    if (scanned > 0) {
      this.tracker?.complete("logo-dexscreener", `${filled} logos from DexScreener`);
      this.logger.info("DexScreener logo sweep complete", {
        filled,
        scanned,
        transientSkips: transient.size,
      });
      return "worked";
    }
    this.tracker?.markComplete("logo-dexscreener", "No empty logos to fill");
    return "drained";
  }

  private async runBackgroundBackfill(): Promise<void> {
    while (this.running) {
      try {
        await this.backfillPass();
      } catch (err) {
        this.tracker?.fail("logo-dexscreener", err instanceof Error ? err.message : String(err));
        this.background.logFailure(this.logger, "warn", "DexScreener logo sweep failed; will retry", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      // Drained or crashed either way: rest, then look for newly listed tokens.
      for (let waited = 0; this.running && waited < IDLE_SLEEP_MS; waited += 1_000) {
        await this.background.sleep(1_000);
      }
    }
  }
}
