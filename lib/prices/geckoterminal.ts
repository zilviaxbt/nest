/**
 * GeckoTerminal price fallback for Robinhood Chain tokens when Nest/Blockscout
 * lack a trustworthy USD quote.
 */

const NETWORK = process.env.GECKOTERMINAL_NETWORK || "robinhood";
const BASE = "https://api.geckoterminal.com/api/v2";

export async function fetchGeckoTerminalPrices(
  addresses: string[],
): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  const unique = [
    ...new Set(
      addresses
        .map((a) => a.trim().toLowerCase())
        .filter((a) => /^0x[a-f0-9]{40}$/.test(a)),
    ),
  ];
  if (unique.length === 0) return out;

  // Multi endpoint accepts up to ~30 addresses per call
  const chunkSize = 25;
  for (let i = 0; i < unique.length; i += chunkSize) {
    const chunk = unique.slice(i, i + chunkSize);
    try {
      const url = `${BASE}/networks/${NETWORK}/tokens/multi/${chunk.join(",")}`;
      const res = await fetch(url, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(15_000),
        next: { revalidate: 60 },
      });
      if (!res.ok) {
        console.warn(`[geckoterminal] multi → ${res.status}`);
        continue;
      }
      const json = (await res.json()) as {
        data?: Array<{
          attributes?: { address?: string; price_usd?: string | null };
        }>;
      };
      for (const row of json.data ?? []) {
        const addr = (row.attributes?.address ?? "").toLowerCase();
        const price = Number(row.attributes?.price_usd);
        if (addr && Number.isFinite(price) && price > 0) out[addr] = price;
      }
    } catch (e) {
      console.warn("[geckoterminal] multi failed:", e);
    }
  }

  return out;
}

export type GeckoOhlcvPoint = { t: number; close: number };

/**
 * Daily USD OHLCV closes for tokens (via each token's top pool).
 * Used for wallet cost-basis when Nest wallet swaps are unavailable.
 */
export async function fetchGeckoTerminalOhlcv(
  addresses: string[],
  opts?: { limitDays?: number; concurrency?: number },
): Promise<Map<string, GeckoOhlcvPoint[]>> {
  const out = new Map<string, GeckoOhlcvPoint[]>();
  const unique = [
    ...new Set(
      addresses
        .map((a) => a.trim().toLowerCase())
        .filter((a) => /^0x[a-f0-9]{40}$/.test(a)),
    ),
  ].slice(0, 8); // stay under free-tier rate limits
  if (unique.length === 0) return out;

  const limitDays = Math.min(Math.max(opts?.limitDays ?? 90, 7), 180);

  // Sequential with spacing — parallel OHLCV bursts get 429'd.
  for (const addr of unique) {
    try {
      const poolsRes = await fetch(
        `${BASE}/networks/${NETWORK}/tokens/${addr}/pools?page=1`,
        {
          headers: { Accept: "application/json" },
          signal: AbortSignal.timeout(12_000),
        },
      );
      if (!poolsRes.ok) {
        await new Promise((r) => setTimeout(r, 1100));
        continue;
      }
      const poolsJson = (await poolsRes.json()) as {
        data?: Array<{ attributes?: { address?: string } }>;
      };
      const pool = poolsJson.data?.[0]?.attributes?.address?.toLowerCase();
      if (!pool) {
        await new Promise((r) => setTimeout(r, 800));
        continue;
      }

      const ohlcvRes = await fetch(
        `${BASE}/networks/${NETWORK}/pools/${pool}/ohlcv/day?aggregate=1&limit=${limitDays}`,
        {
          headers: { Accept: "application/json" },
          signal: AbortSignal.timeout(12_000),
        },
      );
      if (ohlcvRes.ok) {
        const ohlcvJson = (await ohlcvRes.json()) as {
          data?: { attributes?: { ohlcv_list?: number[][] } };
        };
        // Each row: [timestamp, open, high, low, close, volume]
        const series = (ohlcvJson.data?.attributes?.ohlcv_list ?? [])
          .map((row) => ({
            t: Number(row[0]),
            close: Number(row[4]),
          }))
          .filter(
            (c) => Number.isFinite(c.t) && Number.isFinite(c.close) && c.close > 0,
          )
          .sort((a, b) => a.t - b.t);
        if (series.length) out.set(addr, series);
      }
    } catch (e) {
      console.warn(`[geckoterminal] ohlcv failed for ${addr}:`, e);
    }
    await new Promise((r) => setTimeout(r, 1100));
  }
  return out;
}

/** Closest at-or-before close; falls back to earliest candle. */
export function priceFromOhlcv(
  series: GeckoOhlcvPoint[] | undefined,
  tsMs: number,
): number | null {
  if (!series?.length) return null;
  const tsSec = Math.floor(tsMs / 1000);
  let best: number | null = null;
  for (const c of series) {
    if (c.t <= tsSec) best = c.close;
    else break;
  }
  if (best != null && best > 0) return best;
  return series[0]!.close > 0 ? series[0]!.close : null;
}
