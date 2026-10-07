import type { IChainClient, ILifecycle, ILogger, IRepositories } from "../interfaces";
import { BackgroundWork } from "../lifecycle/BackgroundWork";

/**
 * Launch-card images. History of this file, because the source moved twice:
 * pad tokens ONCE carried their image on-chain (a `logo()` view — the NOXA
 * era), but NOXA died in July and today's pads' tokens revert on that call.
 * The general logo pipeline is Dexscreener-sourced, which barely knows fresh
 * memecoins (7 of one day's 3,265 launch tokens had a logo). What actually
 * knows them is GeckoTerminal: its Robinhood network indexes new pools within
 * minutes-to-hours and serves token image URLs.
 *
 * So: one bounded GeckoTerminal call per tick — up to 30 of the newest
 * logoless launch tokens — storing hits through tokens.updateLogo. Misses are
 * throttled with the job's OWN in-memory attempt map (a 6h recheck), NOT the
 * shared logo_checked_at stamp: the Dexscreener enrichment service stamps the
 * same tokens on its own cadence, and two services contending for one stamp
 * starved the previous version of this job into doing nothing.
 *
 * Rate discipline: 1 API call / 45s ≈ 80/hour — far inside Gecko's public
 * limits, and nothing here rides a page path.
 */
const TICK_MS = 45_000;
const KICK_MS = 15_000;
const BATCH = 30;
/** How far back to consider launches — older ones belong to Dexscreener. */
const LOOKBACK_SEC = 7 * 86_400;
/**
 * Re-ask cadence, age-dependent: Gecko indexes a new pool within minutes to
 * hours, so a token asked at minute two must not wait six hours for its
 * second chance — the launches page IS the newest tokens, and this retry is
 * what closes the visible gap at the top of it. Older tokens settle down to
 * the slow cadence.
 */
const RETRY_FRESH_SEC = 30 * 60;
const FRESH_AGE_SEC = 24 * 3_600;
const RETRY_SEC = 6 * 3_600;
/** In-memory attempt map cap — oldest entries drop; a re-ask is just cheap. */
const ATTEMPT_CAP = 20_000;

const GECKO_NETWORK = process.env.GECKO_NETWORK || "robinhood";
const GECKO_BASE = "https://api.geckoterminal.com/api/v2";

export class LaunchLogoJob implements ILifecycle {
  private readonly logger: ILogger;
  private timer: ReturnType<typeof setInterval> | null = null;
  private kick: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  /** The tick in flight, for stop() to wait on. */
  private readonly background = new BackgroundWork();
  /** token(lower) → last attempt (sec). Session-local; restarts re-ask, fine. */
  private readonly attempted = new Map<string, number>();

  constructor(
    private readonly repos: IRepositories,
    _client: IChainClient,
    logger: ILogger,
  ) {
    this.logger = logger.child("launch-logos");
  }

  public async start(): Promise<void> {
    this.background.reset();
    this.kick = setTimeout(() => this.background.run(() => this.tick()), KICK_MS);
    this.kick.unref?.();
    this.timer = setInterval(() => this.background.run(() => this.tick()), TICK_MS);
    this.timer.unref?.();
    this.logger.info("started", { batch: BATCH, tickMs: TICK_MS, network: GECKO_NETWORK });
  }

  /** Resolves once the tick in flight has stored what it fetched. */
  public async stop(): Promise<void> {
    if (this.kick) clearTimeout(this.kick);
    this.kick = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.background.settle();
  }

  private async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const nowSec = Math.floor(Date.now() / 1000);
      const recent = await this.repos.launches.listSince(nowSec - LOOKBACK_SEC, 300);
      if (recent.length === 0) return;

      const launchTs = new Map(recent.map((l) => [l.token.toLowerCase(), l.ts]));
      const addrs = [...new Set(recent.map((l) => l.token.toLowerCase()))];
      const tokens = await this.repos.tokens.getMany(addrs);
      const batch = addrs
        .filter((a) => {
          const t = tokens.get(a);
          if (t?.logoUrl && t.logoUrl.trim() !== "") return false;
          const last = this.attempted.get(a);
          if (last === undefined) return true;
          const age = nowSec - (launchTs.get(a) ?? 0);
          return nowSec - last > (age < FRESH_AGE_SEC ? RETRY_FRESH_SEC : RETRY_SEC);
        })
        .slice(0, BATCH);
      if (batch.length === 0) return;

      for (const a of batch) this.attempted.set(a, nowSec);
      if (this.attempted.size > ATTEMPT_CAP) {
        for (const key of this.attempted.keys()) {
          if (this.attempted.size <= ATTEMPT_CAP) break;
          this.attempted.delete(key);
        }
      }

      const res = await fetch(
        `${GECKO_BASE}/networks/${GECKO_NETWORK}/tokens/multi/${batch.join(",")}`,
        { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15_000) },
      );
      if (!res.ok) {
        this.logger.debug("Gecko token lookup refused", { status: res.status });
        return;
      }
      const json = (await res.json()) as {
        data?: Array<{ attributes?: { address?: string; image_url?: string | null } }>;
      };

      let stored = 0;
      for (const item of json.data ?? []) {
        const address = item.attributes?.address?.toLowerCase();
        const image = item.attributes?.image_url;
        if (!address || !batch.includes(address)) continue;
        // Gecko's "no image yet" placeholder contains "missing" — skip it;
        // only real https URLs are worth storing (the UI hotlinks them).
        if (typeof image !== "string" || !/^https:\/\//i.test(image) || image.includes("missing")) {
          continue;
        }
        await this.repos.tokens.updateLogo(address, image);
        stored += 1;
      }
      if (stored > 0) this.logger.debug("Launch logos stored", { stored, tried: batch.length });
    } catch (err) {
      this.background.logFailure(this.logger, "warn", "Launch logo tick failed; next tick retries", {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.running = false;
    }
  }
}
