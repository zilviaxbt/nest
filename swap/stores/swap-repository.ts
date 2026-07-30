import type { SwapRecord } from "../domain/types";

/**
 * Durable swap history storage.
 *
 * Production preference is PostgreSQL / the existing primary database. Token
 * amounts are stored as base-unit strings (never JS floats). The in-memory
 * implementation is for local development and tests.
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

const NON_TERMINAL_STATUSES = new Set([
  "QUOTE_READY",
  "AWAITING_NETWORK_SWITCH",
  "AWAITING_APPROVAL_SIGNATURE",
  "APPROVAL_SUBMITTED",
  "APPROVAL_PENDING",
  "APPROVAL_CONFIRMED",
  "AWAITING_PERMIT_SIGNATURE",
  "AWAITING_SWAP_SIGNATURE",
  "AWAITING_ORDER_SIGNATURE",
  "ORDER_SUBMITTED",
  "SOURCE_TRANSACTION_SUBMITTED",
  "SOURCE_TRANSACTION_PENDING",
  "SOURCE_TRANSACTION_CONFIRMED",
  "BRIDGE_PENDING",
  "DESTINATION_EXECUTION_PENDING",
  "DESTINATION_TRANSACTION_CONFIRMED",
]);

export class InMemorySwapRepository implements SwapRepository {
  private map = new Map<string, SwapRecord>();

  async create(record: SwapRecord): Promise<void> {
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
      if (NON_TERMINAL_STATUSES.has(r.status)) out.push(r);
      if (out.length >= limit) break;
    }
    return out;
  }
}
