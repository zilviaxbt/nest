import { erc20Abi, formatUnits, getAddress } from "viem";
import { nestApiHeaders } from "@/lib/http/nest-api";
import { getSwapConfig } from "../config/swap-config";
import { ROBINHOOD_CHAIN_ID } from "../domain/chains";
import { getRpcClient } from "../rpc/rpc-clients";
import { swapLogger } from "../observability/logger";

/**
 * A wallet's $NEST holding, valued in USD.
 *
 * `usdValue` is `null` when it could not be determined (no token configured, RPC
 * unavailable, or no price). Callers MUST treat an unknown value as "does not
 * qualify for the discount" so we never grant a lower fee we can't verify.
 */
export interface NestHolding {
  /** Human-readable $NEST balance. */
  balance: number;
  /** $NEST price in USD, or null if unavailable. */
  priceUsd: number | null;
  /** balance * priceUsd, or null if unknown. */
  usdValue: number | null;
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const EMPTY: NestHolding = { balance: 0, priceUsd: null, usdValue: null };
const PRICE_FETCH_TIMEOUT_MS = 2500;

/**
 * Reads a connected wallet's $NEST balance on Robinhood Chain and values it in
 * USD, so the fee tier (0.15% vs 0.30%) can be resolved server-side.
 *
 * SECURITY: this is server-only. The client never sends holdings or fee tier —
 * both are derived here from the on-chain balance so a user cannot self-report a
 * balance to obtain the discount. Results are cached per wallet with a short TTL
 * to keep RPC load bounded when hundreds/thousands of quotes hit at once.
 */
export class NestHoldingsService {
  private readonly holdingCache = new Map<string, CacheEntry<NestHolding>>();
  private priceCache: CacheEntry<number | null> | null = null;
  private decimalsCache: number | null = null;

  /** Value of a wallet's $NEST holding in USD (cached). */
  async getHoldingUsd(wallet: string): Promise<NestHolding> {
    const cfg = getSwapConfig();
    if (!cfg.fee.nestToken) return EMPTY;

    let owner: `0x${string}`;
    try {
      owner = getAddress(wallet);
    } catch {
      return EMPTY;
    }

    const key = owner.toLowerCase();
    const now = Date.now();
    const cached = this.holdingCache.get(key);
    if (cached && cached.expiresAt > now) return cached.value;

    const value = await this.read(owner, cfg.fee.nestToken);
    this.holdingCache.set(key, {
      value,
      expiresAt: now + cfg.fee.holdingsTtlSeconds * 1000,
    });
    // Bound memory: forget the oldest entries if the map grows unbounded.
    if (this.holdingCache.size > 5000) {
      const cutoff = now;
      for (const [k, v] of this.holdingCache) {
        if (v.expiresAt <= cutoff) this.holdingCache.delete(k);
      }
    }
    return value;
  }

  private async read(owner: `0x${string}`, token: `0x${string}`): Promise<NestHolding> {
    const client = getRpcClient(ROBINHOOD_CHAIN_ID);
    if (!client) return EMPTY;

    let balance = 0;
    try {
      const decimals = await this.getDecimals(token);
      const raw = (await client.readContract({
        address: token,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [owner],
      })) as bigint;
      balance = Number(formatUnits(raw, decimals));
    } catch (e) {
      swapLogger.warn("holdings.balance_read_failed", {
        code: e instanceof Error ? e.name : "unknown",
      });
      return EMPTY;
    }

    const priceUsd = await this.getNestPriceUsd();
    const usdValue = priceUsd != null ? balance * priceUsd : null;
    return { balance, priceUsd, usdValue };
  }

  private async getDecimals(token: `0x${string}`): Promise<number> {
    if (this.decimalsCache != null) return this.decimalsCache;
    const client = getRpcClient(ROBINHOOD_CHAIN_ID);
    if (!client) return 18;
    try {
      const dec = Number(
        await client.readContract({ address: token, abi: erc20Abi, functionName: "decimals" })
      );
      this.decimalsCache = Number.isFinite(dec) ? dec : 18;
    } catch {
      this.decimalsCache = 18;
    }
    return this.decimalsCache;
  }

  /**
   * $NEST price in USD from the Nest analytics backend (same source the
   * portfolio uses). Cached with the holdings TTL. Returns null on any failure
   * so the caller falls back to the standard fee rather than guessing a price.
   */
  private async getNestPriceUsd(): Promise<number | null> {
    const cfg = getSwapConfig();
    if (!cfg.fee.nestToken) return null;
    const now = Date.now();
    if (this.priceCache && this.priceCache.expiresAt > now) return this.priceCache.value;

    let price: number | null = null;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), PRICE_FETCH_TIMEOUT_MS);
    try {
      const url = `${cfg.analyticsApiUrl}/tokens/${cfg.fee.nestToken.toLowerCase()}?lite=1`;
      // Same backend as the rest of the app, so it needs the same gate token.
      // Sourced from lib/env rather than swap-config so one deployment secret has
      // one home; without it this call alone 401s once API_AUTH_TOKEN is set and
      // the fee discount silently reverts to the standard tier.
      const res = await fetch(url, {
        signal: controller.signal,
        cache: "no-store",
        headers: nestApiHeaders(),
      });
      if (res.ok) {
        const json = (await res.json()) as { priceUsd?: unknown };
        if (typeof json.priceUsd === "number" && Number.isFinite(json.priceUsd) && json.priceUsd > 0) {
          price = json.priceUsd;
        }
      }
    } catch {
      // Price source unavailable — leave price null (standard fee applies).
    } finally {
      clearTimeout(timeout);
    }

    this.priceCache = { value: price, expiresAt: now + cfg.fee.holdingsTtlSeconds * 1000 };
    return price;
  }
}
