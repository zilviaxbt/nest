/**
 * Lightweight DexScreener logo lookup — one API call per token.
 * Used when the Nest backend has not yet stored a logo for a token.
 */

const DS_BASE = "https://api.dexscreener.com";

/**
 * In-memory logo cache shared by every DexScreener fallback path.
 *
 * Positive entries (a real URL) never expire — token logos are effectively
 * immutable once published. Negative entries ("checked, none found") expire so
 * a token whose logo is uploaded later surfaces without a process restart;
 * previously one call path never negative-cached (re-fetching every logo-less
 * token on each refresh) while another negative-cached forever. Size-capped so
 * an unbounded token universe cannot grow the map forever.
 */
export class LogoCache {
  private readonly entries = new Map<string, { url: string | null; expires: number }>();

  constructor(
    private readonly maxEntries = 2000,
    /** How long a "no logo found" result is trusted before re-checking. */
    private readonly negativeTtlMs = 3 * 60 * 60 * 1000,
  ) {}

  /** `string` = known URL, `null` = known miss (still fresh), `undefined` = unknown. */
  get(address: string): string | null | undefined {
    const key = address.toLowerCase();
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expires) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.url;
  }

  has(address: string): boolean {
    return this.get(address) !== undefined;
  }

  set(address: string, url: string | null): void {
    const key = address.toLowerCase();
    // Evict oldest-inserted entries at the cap; positives dominate long-term and
    // insertion order is a good-enough proxy for age here.
    while (!this.entries.has(key) && this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    this.entries.set(key, {
      url,
      expires: url ? Number.POSITIVE_INFINITY : Date.now() + this.negativeTtlMs,
    });
  }

  get size(): number {
    return this.entries.size;
  }
}

interface DsPairLite {
  chainId?: string;
  info?: { imageUrl?: string };
  baseToken?: { address?: string };
  liquidity?: { usd?: number };
}

/** Fetch logo URLs for tokens from DexScreener's token-pairs endpoint. */
export async function fetchDexscreenerLogos(
  chainId: string,
  addresses: string[],
  concurrency = 8,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const unique = [...new Set(addresses.map((a) => a.toLowerCase()))];
  if (unique.length === 0) return out;

  for (let i = 0; i < unique.length; i += concurrency) {
    const batch = unique.slice(i, i + concurrency);
    await Promise.all(
      batch.map(async (addr) => {
        try {
          const res = await fetch(
            `${DS_BASE}/token-pairs/v1/${encodeURIComponent(chainId)}/${encodeURIComponent(addr)}`,
            { signal: AbortSignal.timeout(10_000), headers: { Accept: "application/json" } },
          );
          if (!res.ok) return;
          const pairs = (await res.json()) as DsPairLite[];
          if (!Array.isArray(pairs) || pairs.length === 0) return;

          const onChain = pairs.filter((p) => p.chainId === chainId);
          const best = [...onChain].sort(
            (a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0),
          )[0];
          if (!best?.info?.imageUrl) return;
          if (best.baseToken?.address?.toLowerCase() === addr) {
            out.set(addr, best.info.imageUrl);
          }
        } catch {
          /* skip */
        }
      }),
    );
  }

  return out;
}
