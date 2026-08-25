import { Interface } from "ethers";

import type { IChainClient, ILifecycle, ILogger, IRepositories } from "../interfaces";
import { resolveTokenLogoUri } from "../utils/logoUri";

/**
 * Launchpad tokens bake their uploaded image into the CONTRACT — a `logo()`
 * view returning a URI. The general logo pipeline (Dexscreener-sourced) never
 * learns fresh memecoins, so launch cards rendered letter avatars while the
 * real image sat one eth_call away (owner-reported, 2026-08-25; only 7 of the
 * last day's 3,265 launch tokens had a logo).
 *
 * This job walks RECENT launches' tokens that still lack a logo, asks each
 * contract once, and stores what it finds through the existing token-logo
 * seams: filterLogoEligible (respects the checked-at stamp), updateLogo,
 * markLogoChecked — so a token without a logo() function is stamped and not
 * re-called every tick, and the Dexscreener enrichment path stays untouched
 * as the later fallback for tokens that graduate to listings.
 *
 * Gentle by design (the shared-box discipline): a small bounded batch of
 * eth_calls per tick, newest launches first, nothing on any page path.
 */
const TICK_MS = 45_000;
const KICK_MS = 15_000;
const BATCH = 10;
/** How far back to consider launches — older ones belong to Dexscreener. */
const LOOKBACK_SEC = 7 * 86_400;
/** Re-ask a logoless contract after this long (it may adopt one later). */
const RECHECK_SEC = 24 * 3_600;

const LOGO_ABI = new Interface(["function logo() view returns (string)"]);

export class LaunchLogoJob implements ILifecycle {
  private readonly logger: ILogger;
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(
    private readonly repos: IRepositories,
    private readonly client: IChainClient,
    logger: ILogger,
  ) {
    this.logger = logger.child("launch-logos");
  }

  public async start(): Promise<void> {
    const kick = setTimeout(() => void this.tick(), KICK_MS);
    kick.unref?.();
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref?.();
    this.logger.info("started", { batch: BATCH, tickMs: TICK_MS });
  }

  public async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const nowSec = Math.floor(Date.now() / 1000);
      const recent = await this.repos.launches.listSince(nowSec - LOOKBACK_SEC, 300);
      if (recent.length === 0) return;
      // filterLogoEligible keeps only tokens with no logo whose last attempt
      // is older than the recheck window — the stamp does the rate limiting.
      const eligible = await this.repos.tokens.filterLogoEligible(
        recent.map((l) => l.token.toLowerCase()),
        nowSec - RECHECK_SEC,
      );
      const batch = eligible.slice(0, BATCH);
      if (batch.length === 0) return;

      let stored = 0;
      const checked: string[] = [];
      for (const token of batch) {
        checked.push(token);
        try {
          const res = await this.client.call(token, LOGO_ABI.encodeFunctionData("logo", []));
          const raw = LOGO_ABI.decodeFunctionResult("logo", res)[0] as string;
          const url = resolveTokenLogoUri(String(raw));
          if (url) {
            await this.repos.tokens.updateLogo(token, url);
            stored += 1;
          }
        } catch {
          // Not a pad token, or no logo() — the stamp below stops re-calls.
        }
      }
      await this.repos.tokens.markLogoChecked(checked, nowSec);
      if (stored > 0) this.logger.debug("Launch logos stored", { stored, tried: batch.length });
    } catch (err) {
      this.logger.warn("Launch logo tick failed; next tick retries", {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.running = false;
    }
  }
}
