/**
 * Lightweight DexScreener logo lookup — one API call per token.
 * Used when the Nest backend has not yet stored a logo for a token.
 */

const DS_BASE = "https://api.dexscreener.com";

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
