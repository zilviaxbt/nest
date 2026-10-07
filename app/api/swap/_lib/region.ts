import { EDGE_GEO_HEADER, resolveEdgeCountry, type EdgeCountryReason } from "@/lib/http/edge-country";
import { getRegionConfig } from "@/swap/config/region-config";
import type { SwapRequestContext } from "@/swap/domain/region-policy";
import { swapLogger } from "@/swap/observability/logger";

/**
 * Reasons that mean the region setup is broken on this deployment, not that the
 * user is unusual: the edge contract, or an invalid region variable.
 */
type UnverifiedReason = Exclude<EdgeCountryReason, "edge" | "unknown_code"> | "config_invalid";

const WARN_EVERY_MS = 10 * 60 * 1000;
const lastWarnedAt = new Map<UnverifiedReason, number>();

/**
 * At most one `region.edge_geo_unverified` line per reason per 10 minutes per
 * module instance: a deleted Cloudflare rule or a half-done secret rotation
 * shows up in `pm2 logs` within minutes even when nobody trades a Stock Token,
 * and a burst of one reason (say, direct-to-origin probes) cannot hide another.
 * Never logs the header value.
 */
function warnUnverified(reason: UnverifiedReason): void {
  const now = Date.now();
  if (now - (lastWarnedAt.get(reason) ?? -Infinity) < WARN_EVERY_MS) return;
  lastWarnedAt.set(reason, now);
  swapLogger.warn("region.edge_geo_unverified", { reason });
}

/**
 * The requester's country for the swap region block, for the quote, execute,
 * approval and token routes to pass to their service call. Comes ONLY from the
 * secret-bound edge header (see lib/http/edge-country.ts); CF-IPCountry,
 * X-Forwarded-For and every client-supplied field are ignored, and the
 * rate-limit IP setting (TRUST_PROXY_HEADERS) plays no part. Never throws on
 * header content; an unknown country is refused for Stock Tokens only.
 */
export function swapRequestContext(headers: Headers): SwapRequestContext {
  const cfg = getRegionConfig();
  // An invalid region variable fails closed for Stock Tokens only (region-config.ts):
  // the country is unknown, so every Stock Token swap is refused and nothing else changes.
  if (cfg.invalid) {
    if (process.env.NODE_ENV === "production") warnUnverified("config_invalid");
    return { country: null, countryReason: "config_invalid" };
  }
  // Local development only: region-config refuses SWAP_DEV_COUNTRY in production.
  if (cfg.devCountry) return { country: cfg.devCountry, countryReason: "dev_override" };
  const r = resolveEdgeCountry(headers.get(EDGE_GEO_HEADER), cfg.edgeGeoSecrets);
  if (process.env.NODE_ENV === "production" && r.reason !== "edge" && r.reason !== "unknown_code") {
    warnUnverified(r.reason);
  }
  return { country: r.country, countryReason: r.reason };
}

/** Test-only: forget when each reason last warned. */
export function resetRegionWarnings(): void {
  lastWarnedAt.clear();
}
