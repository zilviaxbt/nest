import { isTerminal } from "../domain/swap-status";
import type { SwapRecord } from "../domain/types";

/**
 * Durable swap history storage.
 *
 * Production is Redis (`RedisSwapRepository`) — records must outlive the process
 * and be readable from any replica, since a deploy in the middle of a cross-chain
 * swap otherwise destroys the only copy of it. Token amounts are stored as
 * base-unit strings (never JS floats). The in-memory implementation is the
 * fallback for local development and tests.
 */
export interface SwapRepository {
  create(record: SwapRecord): Promise<void>;
  get(id: string): Promise<SwapRecord | null>;
  update(record: SwapRecord): Promise<void>;
  findByPlanId(planId: string): Promise<SwapRecord | null>;
  findByOrderId(orderId: string): Promise<SwapRecord | null>;
  /** Non-terminal records, for the reconciliation sweep. */
  listReconcilable(limit?: number): Promise<SwapRecord[]>;
}

/**
 * Retention for a record still in flight, measured from its last write. Long
 * enough to outlive a slow bridge and a lagging provider status API; past it
 * there is no realistic outcome left to reconcile, and the sweep has already
 * retired anything that never got a provider handle.
 */
export const ACTIVE_RECORD_TTL_MS = 24 * 60 * 60_000;

/**
 * Retention once a record is terminal. A user who reopens the tab days after a
 * swap still sees how it ended, but completed history is not kept forever —
 * this is a settlement record, not an audit log.
 */
export const TERMINAL_RECORD_TTL_MS = 7 * 24 * 60 * 60_000;

/** Records held in memory. Bounds a fallback store nothing else evicts. */
const MAX_ENTRIES = 5000;

/** In-memory store. Not durable, and not safe across multiple server instances. */
export class InMemorySwapRepository implements SwapRepository {
  private map = new Map<string, SwapRecord>();

  private evict(now = Date.now()): void {
    for (const [id, r] of this.map) {
      const ttl = isTerminal(r.status) ? TERMINAL_RECORD_TTL_MS : ACTIVE_RECORD_TTL_MS;
      if (now - r.updatedAt > ttl) this.map.delete(id);
    }
    if (this.map.size <= MAX_ENTRIES) return;
    // Still over cap with everything inside its retention window: drop settled
    // records first, since an in-flight swap is the one a user is waiting on.
    // `update` re-sets an existing key, which leaves insertion order alone, so
    // the remaining pass drops oldest-created first.
    for (const [id, r] of this.map) {
      if (this.map.size <= MAX_ENTRIES) break;
      if (isTerminal(r.status)) this.map.delete(id);
    }
    for (const id of this.map.keys()) {
      if (this.map.size <= MAX_ENTRIES) break;
      this.map.delete(id);
    }
  }

  async create(record: SwapRecord): Promise<void> {
    this.evict();
    this.map.set(record.id, record);
  }

  async get(id: string): Promise<SwapRecord | null> {
    return this.map.get(id) ?? null;
  }

  async update(record: SwapRecord): Promise<void> {
    record.updatedAt = Date.now();
    this.map.set(record.id, record);
  }

  async findByPlanId(planId: string): Promise<SwapRecord | null> {
    for (const r of this.map.values()) {
      if (r.providerPlanId === planId) return r;
    }
    return null;
  }

  async findByOrderId(orderId: string): Promise<SwapRecord | null> {
    for (const r of this.map.values()) {
      if (r.providerOrderId === orderId) return r;
    }
    return null;
  }

  async listReconcilable(limit = 100): Promise<SwapRecord[]> {
    const out: SwapRecord[] = [];
    for (const r of this.map.values()) {
      if (!isTerminal(r.status)) out.push(r);
      if (out.length >= limit) break;
    }
    return out;
  }
}
