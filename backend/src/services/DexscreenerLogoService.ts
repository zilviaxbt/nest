import type { ILogger } from "../interfaces";

const DS_BASE = "https://api.dexscreener.com";

export interface DsPairLite {
  chainId?: string;
  info?: { imageUrl?: string };
  baseToken?: { address?: string };
  liquidity?: { usd?: number };
}

/**
 * Optional DexScreener fallback for token logos when on-chain `logo()` is unavailable.
 * Uses the lightweight token-pairs endpoint (one call per token).
 */
export class DexscreenerLogoService {
  private readonly logger: ILogger;

  constructor(
    private readonly chainId: string,
    public readonly enabled: boolean,
    logger: ILogger,
  ) {
    this.logger = logger.child("dexscreener-logo");
  }

  /** Fetch logo URLs for many tokens concurrently. */
  public async fetchLogos(
    addresses: string[],
    concurrency = 12,
  ): Promise<Map<string, string>> {
    return (await this.fetchLogosDetailed(addresses, concurrency)).found;
  }

  /**
   * Like {@link fetchLogos}, but the caller also learns which addresses
   * DexScreener DEFINITIVELY has no logo for (a 200 answer with no image) —
   * those are safe to negative-cache. Transient failures (429/5xx/timeout) are
   * in neither set, so they stay eligible for retry. Sub-batches are paced to
   * ~4 requests/second: the public API allows ~300/min, and an unpaced sweep
   * turns into a silent 429 storm that reads as "no logo everywhere".
   *
   * `opts` is for a caller that can stop (the background sweep): once
   * `stopped()` returns true no further sub-batch is sent, and the answers so
   * far come back, the rest in neither set. `sleep` is the pacing wait, so
   * the caller's stop can cut it short.
   */
  public async fetchLogosDetailed(
    addresses: string[],
    concurrency = 12,
    opts: { stopped?: () => boolean; sleep?: (ms: number) => Promise<void> } = {},
  ): Promise<{ found: Map<string, string>; definitiveMisses: Set<string> }> {
    const found = new Map<string, string>();
    const definitiveMisses = new Set<string>();
    if (!this.enabled) return { found, definitiveMisses };
    const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

    const unique = [...new Set(addresses.map((a) => a.toLowerCase()))];
    for (let i = 0; i < unique.length; i += concurrency) {
      if (opts.stopped?.()) break;
      const batch = unique.slice(i, i + concurrency);
      const startedAt = Date.now();
      await Promise.all(
        batch.map(async (addr) => {
          const res = await this.fetchOne(addr);
          if (res.url) found.set(addr, res.url);
          else if (res.definitive) definitiveMisses.add(addr);
        }),
      );
      // Pace: each request-slot gets 250ms (~4/s) minus the time already spent.
      const budgetMs = batch.length * 250;
      const remaining = budgetMs - (Date.now() - startedAt);
      if (remaining > 0 && i + concurrency < unique.length) {
        await sleep(remaining);
      }
    }
    return { found, definitiveMisses };
  }

  /** Fetch a logo URL for a single token address. */
  public async fetchLogo(address: string): Promise<string | null> {
    return (await this.fetchOne(address)).url;
  }

  private async fetchOne(
    address: string,
  ): Promise<{ url: string | null; definitive: boolean }> {
    if (!this.enabled) return { url: null, definitive: false };
    const key = address.toLowerCase();
    try {
      const res = await fetch(
        `${DS_BASE}/token-pairs/v1/${encodeURIComponent(this.chainId)}/${encodeURIComponent(key)}`,
        { signal: AbortSignal.timeout(10_000), headers: { Accept: "application/json" } },
      );
      // Only a 2xx answer is DexScreener actually speaking; a 429/5xx says
      // nothing about the token and must not be cached as "no logo".
      if (!res.ok) {
        this.logger.debug("DexScreener logo fetch non-OK", { address: key, status: res.status });
        return { url: null, definitive: false };
      }
      const pairs = (await res.json()) as DsPairLite[];
      return { url: this.pickLogo(key, pairs), definitive: true };
    } catch (err) {
      this.logger.debug("DexScreener logo fetch failed", {
        address: key,
        error: err instanceof Error ? err.message : String(err),
      });
      return { url: null, definitive: false };
    }
  }

  private pickLogo(address: string, pairs: DsPairLite[]): string | null {
    return pickLogoFromPairs(this.chainId, address, pairs);
  }
}

/**
 * Best base-side image for `address` across its DexScreener pairs.
 *
 * `pair.info.imageUrl` is the BASE token's image, so only pairs with this
 * token on their base side count. The old picker looked at the single
 * highest-liquidity pair and gave up if the token sat on its QUOTE side —
 * which wrongly negative-cached tokens whose top pair is oriented the other
 * way even when a smaller pair carried their image (2026-08-22: part of why
 * 42 of the top-100 base tokens "had no logo"). Exported for tests.
 */
export function pickLogoFromPairs(
  chainId: string,
  address: string,
  pairs: DsPairLite[],
): string | null {
  if (!Array.isArray(pairs) || pairs.length === 0) return null;
  const sorted = pairs
    .filter((p) => p.chainId === chainId)
    .sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0));
  for (const p of sorted) {
    if (p.baseToken?.address?.toLowerCase() === address && p.info?.imageUrl) {
      return p.info.imageUrl;
    }
  }
  return null;
}
