import type { StoredSwapQuote } from "../domain/types";
import { ensureRedis } from "@/lib/redis";
import type { QuoteStore } from "./quote-store";

function key(id: string): string {
  return `swap:quote:${id}`;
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
    const raw = await redis.get(key(id));
    if (raw == null) return null;
    try {
      const quote = JSON.parse(raw) as StoredSwapQuote;
      if (Date.now() > quote.expiresAt) {
        await redis.del(key(id));
        return null;
      }
      return quote;
    } catch {
      await redis.del(key(id));
      return null;
    }
  }

  async update(quote: StoredSwapQuote): Promise<void> {
    await this.put(quote);
  }

  async markConsumed(id: string, when: number): Promise<void> {
    const quote = await this.get(id);
    if (!quote) return;
    quote.consumedAt = when;
    await this.put(quote);
  }

  async delete(id: string): Promise<void> {
    const redis = await ensureRedis();
    if (!redis) return;
    await redis.del(key(id));
  }
}
