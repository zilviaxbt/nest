import { NextRequest } from "next/server";
import { getServices } from "@/blockchain";
import { apiError } from "@/lib/api-error";
import { env } from "@/lib/env";
import { getOrSet } from "@/lib/indexer/cache";
import { publicCache } from "@/lib/http/cache-headers";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";

/**
 * Shape of `?diagnostic=1`. Kept in step with LaunchMeta in
 * app/launchpads/LaunchpadsClient.tsx — the two disagreed on both the key and the
 * fields, so the launches page's empty-state explanation never rendered.
 */
export type LaunchesMeta = {
  source: string;
  count: number;
  /** The usual reason the list is empty: on-chain discovery needs this address. */
  launchFactoryConfigured: boolean;
  note: string;
};

export async function GET(request: NextRequest) {
  try {
    // 240/min: the launch surfaces poll while visible (~1.3 req/min/tab), and
    // this budget is per-IP — an office or CGNAT egress must not exhaust it.
    const limited = await enforceRateLimit(request, "launches", 240);
    if (limited) return limited;

    const diagnostic = request.nextUrl.searchParams.get("diagnostic") === "1";
    const launches = await getOrSet(
      "launches:list",
      () => getServices().launches.fetchLaunches(),
      20_000,
    );
    if (diagnostic) {
      const launchFactoryConfigured = Boolean(env.LAUNCH_FACTORY_ADDRESS);
      const meta: LaunchesMeta = {
        source: "indexer",
        count: launches.length,
        launchFactoryConfigured,
        note: launchFactoryConfigured
          ? "Reading launchpad factory events on-chain, plus GeckoTerminal new pools."
          : "LAUNCH_FACTORY_ADDRESS is not set, so on-chain launch discovery is off and only GeckoTerminal new pools are used.",
      };
      return Response.json({ launches, meta }, { headers: publicCache(20, 40) });
    }
    return Response.json(launches, { headers: publicCache(20, 40) });
  } catch (e) {
    console.error("GET /api/launches", e);
    return apiError(e);
  }
}
