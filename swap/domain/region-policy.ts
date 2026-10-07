/**
 * SERVER-ONLY. The one region check for Robinhood Stock Tokens.
 *
 * A swap is refused when either side is a Stock Token and the request's country
 * is restricted OR UNKNOWN. Every other swap is untouched for every country,
 * known or not. The check runs at four sites (gates A and B in
 * QuoteService.createQuote, ExecutionService.execute, ApprovalService.getApproval),
 * each before the first provider call it guards. It never allows anything a
 * site would otherwise refuse.
 *
 * The country arrives as a SwapRequestContext built per request by the BFF route
 * (app/api/swap/_lib/region.ts) from the secret-bound edge header. It is a
 * required, server-only parameter and is never added to the browser-shared
 * request types (NestQuoteRequest, NestExecuteRequest, AdvancePlanRequest), so a
 * client can neither set it nor skip it.
 */

import type { EdgeCountryReason } from "@/lib/http/edge-country";
import { REGION_BLOCK_MESSAGE, regionTicker } from "@/lib/swap/region-copy";
import { getRegionConfig } from "../config/region-config";
import { SwapError } from "./errors";
import { classifyStockToken, type StockSource, type StockVerdict } from "./stock-tokens";
import type { TokenRef } from "./token-ref";

/** `config_invalid`: a region variable is invalid, so the block failed closed (region-config.ts). */
export type CountryReason = EdgeCountryReason | "dev_override" | "config_invalid";

export interface SwapRequestContext {
  /** ISO 3166-1 alpha-2, upper case; null = unknown, which is treated as restricted. */
  readonly country: string | null;
  readonly countryReason: CountryReason;
}

export type RegionStage = "quote" | "execute" | "approval";

export interface RegionSide {
  readonly chainId: number;
  /** Any case; keyed lower-case. */
  readonly address: string;
  /** Display only (the on-chain symbol); never identity. */
  readonly symbol: string | null;
  readonly stock: StockVerdict;
}

/** True when this request may not trade Stock Tokens. Unknown country ⇒ true. */
export function isRestrictedRegion(ctx: SwapRequestContext): boolean {
  if (ctx.country === null) return true;
  // Only a verified edge country or the non-production dev override is a country at all.
  if (ctx.countryReason !== "edge" && ctx.countryReason !== "dev_override") return true;
  return getRegionConfig().blockedCountries.has(ctx.country);
}

const sideKey = (s: RegionSide) => `${s.chainId}:${s.address.toLowerCase()}`;

/**
 * Throws SwapError("REGION_RESTRICTED") when either side is a Stock Token and the
 * region is restricted or unknown. The input side is named first (Uniswap's
 * precedence). No I/O.
 */
export function assertRegionAllows(
  ctx: SwapRequestContext,
  tokenIn: RegionSide,
  tokenOut: RegionSide,
  stage: RegionStage
): void {
  const blocked = tokenIn.stock.isStock ? tokenIn : tokenOut.stock.isStock ? tokenOut : null;
  if (!blocked || !isRestrictedRegion(ctx)) return;
  // The registry's issuer-emitted symbol wins over the deployer-controlled on-chain one.
  const raw = blocked.stock.symbol ?? blocked.symbol;
  throw new SwapError("REGION_RESTRICTED", REGION_BLOCK_MESSAGE, {
    token: { chainId: blocked.chainId, address: blocked.address.toLowerCase(), symbol: regionTicker(raw) },
    // Logged once as `region.refused` by respondError; never sent to the client. No IP, ever.
    detail: {
      country: ctx.country ?? "unknown",
      countryReason: ctx.countryReason,
      stage,
      tokenIn: sideKey(tokenIn),
      tokenOut: sideKey(tokenOut),
      blockedToken: sideKey(blocked),
      blockedSymbol: regionTicker(raw),
      stockSource: blocked.stock.source,
    },
  });
}

/**
 * A side rebuilt from a stored quote: the verdict stored at quote time united
 * with the registry and env extras as they are now. No RPC, so execute and
 * approval refuse a codehash-detected token without fetching its code again.
 */
export function storedSide(token: TokenRef, stored: StockSource | null | undefined): RegionSide {
  const now = classifyStockToken(token.chainId, token.address);
  const stock: StockVerdict = now.isStock
    ? now
    : stored
      ? { isStock: true, source: stored, symbol: null }
      : now;
  return { chainId: token.chainId, address: token.address, symbol: token.symbol, stock };
}
