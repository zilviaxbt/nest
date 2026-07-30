/**
 * Best-effort USD close series per token from Nest candles.
 *
 * Resolved server-side via the Nest REST API (`POST /tokens/candle-closes`) so
 * the web app never opens the backend SQLite file directly — the database is
 * owned solely by the backend. The name is kept for call-site compatibility.
 */

import { env } from "@/lib/env";
import { nestApiHeaders } from "@/lib/http/nest-api";

import type { GeckoOhlcvPoint } from "./geckoterminal";

/**
 * Best-effort USD close series per token from Nest candles (via the backend API).
 */
export async function fetchNestLocalCandleCloses(
  tokenKeys: string[],
  spotByToken?: Map<string, number | null | undefined>,
): Promise<Map<string, GeckoOhlcvPoint[]>> {
  const out = new Map<string, GeckoOhlcvPoint[]>();
  const keys = [
    ...new Set(
      tokenKeys
        .map((a) => a.trim().toLowerCase())
        .filter((a) => /^0x[a-f0-9]{40}$/.test(a)),
    ),
  ].slice(0, 16);
  if (keys.length === 0) return out;

  const base = (env.NEST_API_URL ?? "").replace(/\/$/, "");
  if (!base) return out;

  try {
    const res = await fetch(`${base}/tokens/candle-closes`, {
      method: "POST",
      headers: { "content-type": "application/json", ...nestApiHeaders() },
      body: JSON.stringify({
        tokens: keys.map((address) => ({
          address,
          spotUsd: spotByToken?.get(address) ?? null,
        })),
      }),
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return out;

    const data = (await res.json()) as Record<string, GeckoOhlcvPoint[]>;
    for (const [key, series] of Object.entries(data)) {
      if (Array.isArray(series) && series.length > 0) {
        out.set(key.toLowerCase(), series);
      }
    }
  } catch (e) {
    console.warn("[nest-local-candles] api fetch failed:", e);
  }

  return out;
}
