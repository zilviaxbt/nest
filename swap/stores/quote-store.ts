import type { StoredSwapQuote } from "../domain/types";

/**
 * Short-lived server-side quote storage.
 *
 * Production preference is Redis (TTL-native); the in-memory implementation is
 * for local development and tests. The interface is intentionally small so the
 * storage engine is a one-line change in the container.
 */
export interface QuoteStore {
  put(quote: StoredSwapQuote): Promise<void>;
  get(id: string): Promise<StoredSwapQuote | null>;
  update(quote: StoredSwapQuote): Promise<void>;
  markConsumed(id: string, when: number): Promise<void>;
  delete(id: string): Promise<void>;
}

const MAX_ENTRIES = 5000;

/** In-memory TTL store. Not safe across multiple server instances. */
export class InMemoryQuoteStore implements QuoteStore {
  private map = new Map<string, StoredSwapQuote>();

  private evictExpired(now = Date.now()): void {
    for (const [id, q] of this.map) {
      if (now > q.expiresAt) this.map.delete(id);
    }
    if (this.map.size > MAX_ENTRIES) {
      const excess = this.map.size - MAX_ENTRIES;
      let removed = 0;
      for (const id of this.map.keys()) {
        if (removed >= excess) break;
        this.map.delete(id);
        removed++;
      }
    }
  }

  async put(quote: StoredSwapQuote): Promise<void> {
    this.evictExpired();
    this.map.set(quote.id, quote);
  }

  async get(id: string): Promise<StoredSwapQuote | null> {
    const q = this.map.get(id);
    if (!q) return null;
    if (Date.now() > q.expiresAt) {
      this.map.delete(id);
      return null;
    }
    return q;
  }

  async update(quote: StoredSwapQuote): Promise<void> {
    this.map.set(quote.id, quote);
  }

  async markConsumed(id: string, when: number): Promise<void> {
    const q = this.map.get(id);
    if (q) {
      q.consumedAt = when;
      this.map.set(id, q);
    }
  }

  async delete(id: string): Promise<void> {
    this.map.delete(id);
  }
}
