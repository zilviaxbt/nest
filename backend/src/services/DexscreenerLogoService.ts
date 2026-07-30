import type { ILogger } from "../interfaces";

const DS_BASE = "https://api.dexscreener.com";

interface DsPairLite {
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
    const out = new Map<string, string>();
    if (!this.enabled) return out;

    const unique = [...new Set(addresses.map((a) => a.toLowerCase()))];
    for (let i = 0; i < unique.length; i += concurrency) {
      const batch = unique.slice(i, i + concurrency);
      await Promise.all(
        batch.map(async (addr) => {
          const url = await this.fetchLogo(addr);
          if (url) out.set(addr, url);
        }),
      );
    }
    return out;
  }

  /** Fetch a logo URL for a single token address. */
  public async fetchLogo(address: string): Promise<string | null> {
    if (!this.enabled) return null;
    const key = address.toLowerCase();
    try {
      const res = await fetch(
        `${DS_BASE}/token-pairs/v1/${encodeURIComponent(this.chainId)}/${encodeURIComponent(key)}`,
        { signal: AbortSignal.timeout(10_000), headers: { Accept: "application/json" } },
      );
      if (!res.ok) return null;
      const pairs = (await res.json()) as DsPairLite[];
      return this.pickLogo(key, pairs);
    } catch (err) {
      this.logger.debug("DexScreener logo fetch failed", {
        address: key,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  private pickLogo(address: string, pairs: DsPairLite[]): string | null {
    if (!Array.isArray(pairs) || pairs.length === 0) return null;
    const onChain = pairs.filter((p) => p.chainId === this.chainId);
    const best = [...onChain].sort(
      (a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0),
    )[0];
    if (!best?.info?.imageUrl) return null;
    // pair.info.imageUrl is the base token's image.
    if (best.baseToken?.address?.toLowerCase() === address) {
      return best.info.imageUrl;
    }
    return null;
  }
}
