import type { StoredSwapQuote } from "../domain/types";
import { ensureRedis } from "@/lib/redis";
import type { QuoteClaimResult, QuoteStore } from "./quote-store";

function key(id: string): string {
  return `swap:quote:${id}`;
}

/**
 * Consumption lives in its own key so claiming is a single `SET NX` instead of a
 * read-modify-write of the quote, and so the stored payload — which is handed to
 * the provider verbatim — is never re-serialized.
 */
function claimKey(id: string): string {
  return `swap:quote:${id}:claim`;
}

/**
 * Redis-backed quote store for multi-instance Next.js. Quotes are short-lived
 * and use PX TTL derived from `expiresAt`.
 */
export class RedisQuoteStore implements QuoteStore {
  async put(quote: StoredSwapQuote): Promise<void> {
    const redis = await ensureRedis();
    if (!redis) throw new Error("Redis unavailable for quote store");
    const ttl = Math.max(1, quote.expiresAt - Date.now());
    await redis.set(key(quote.id), JSON.stringify(quote), "PX", ttl);
  }

  async get(id: string): Promise<StoredSwapQuote | null> {
    const redis = await ensureRedis();
    if (!redis) return null;
    const [raw, claimedAt] = await redis.mget(key(id), claimKey(id));
    if (raw == null) return null;
    try {
      const quote = JSON.parse(raw) as StoredSwapQuote;
      if (Date.now() > quote.expiresAt) {
        await redis.del(key(id), claimKey(id));
        return null;
      }
      // The claim key is the only authority on consumption.
      if (claimedAt == null) delete quote.consumedAt;
      else quote.consumedAt = Number(claimedAt);
      return quote;
    } catch {
      await redis.del(key(id), claimKey(id));
      return null;
    }
  }

  async update(quote: StoredSwapQuote): Promise<void> {
    await this.put(quote);
  }

  async claim(id: string, when: number): Promise<QuoteClaimResult> {
    const redis = await ensureRedis();
    if (!redis) return { claimed: false, reason: "NOT_FOUND" };
    const quote = await this.get(id);
    if (!quote) return { claimed: false, reason: "NOT_FOUND" };
    const ttl = quote.expiresAt - Date.now();
    if (ttl <= 0) return { claimed: false, reason: "EXPIRED" };
    // The atomic step: exactly one concurrent caller creates the claim key.
    const created = await redis.set(claimKey(id), String(when), "PX", ttl, "NX");
    if (created !== "OK") return { claimed: false, reason: "ALREADY_CONSUMED" };
    return { claimed: true, quote: { ...quote, consumedAt: when } };
  }

  async release(id: string): Promise<void> {
    const redis = await ensureRedis();
    if (!redis) return;
    await redis.del(claimKey(id));
  }

  async delete(id: string): Promise<void> {
    const redis = await ensureRedis();
    if (!redis) return;
    await redis.del(key(id), claimKey(id));
  }
}
