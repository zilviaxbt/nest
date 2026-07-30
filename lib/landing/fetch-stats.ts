import { env } from "@/lib/env";
import { nestApiHeaders } from "@/lib/http/nest-api";

export type LandingStats = {
  pairs: number;
  tokens: number;
  swaps: number;
  nativeUsd: number | null;
};

/** Compact count for landing hero stats (e.g. 1452085 → "1.5M"). */
export function formatStatCount(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n) || n < 0) return "—";
  const abs = Math.abs(n);
  if (abs >= 1e9) return trimFixed(n / 1e9) + "B";
  if (abs >= 1e6) return trimFixed(n / 1e6) + "M";
  if (abs >= 1e3) return trimFixed(n / 1e3) + "K";
  return String(Math.round(n));
}

function trimFixed(n: number): string {
  return n.toFixed(1).replace(/\.0$/, "");
}

/**
 * Indexed Nest screener totals for the marketing landing page.
 * Soft-fails to null so the page still renders if the API is down.
 */
export async function fetchLandingStats(): Promise<LandingStats | null> {
  const base = env.NEST_API_URL?.replace(/\/$/, "");
  if (!base) return null;
  try {
    const res = await fetch(`${base}/stats`, {
      headers: { Accept: "application/json", ...nestApiHeaders() },
      next: { revalidate: 60 },
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as Partial<LandingStats>;
    const pairs = Number(data.pairs);
    const tokens = Number(data.tokens);
    const swaps = Number(data.swaps);
    if (![pairs, tokens, swaps].every((n) => Number.isFinite(n) && n >= 0)) {
      return null;
    }
    const nativeUsd = Number(data.nativeUsd);
    return {
      pairs,
      tokens,
      swaps,
      nativeUsd: Number.isFinite(nativeUsd) && nativeUsd > 0 ? nativeUsd : null,
    };
  } catch {
    return null;
  }
}
