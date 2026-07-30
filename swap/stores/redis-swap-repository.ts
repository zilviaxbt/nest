import { ensureRedis } from "@/lib/redis";
import { isTerminal } from "../domain/swap-status";
import type { SwapRecord } from "../domain/types";
import {
  ACTIVE_RECORD_TTL_MS,
  TERMINAL_RECORD_TTL_MS,
  type SwapRepository,
} from "./swap-repository";

function key(id: string): string {
  return `swap:record:${id}`;
}

/**
 * Provider handles live in their own pointer keys rather than a scan: a plan or
 * order id is the only way back to a record when the provider — not the browser
 * — is the one identifying the swap.
 */
function planKey(planId: string): string {
  return `swap:record:plan:${planId}`;
}

function orderKey(orderId: string): string {
  return `swap:record:order:${orderId}`;
}

/**
 * Sorted set of non-terminal swap ids scored by `updatedAt`.
 *
 * A shared key cannot carry a per-member TTL, so the score doubles as the expiry
 * clock: every write re-scores the member to the same instant the record key's
 * TTL restarts from, which makes a member older than ACTIVE_RECORD_TTL_MS exactly
 * one whose record has already expired. Ascending order also means the sweep
 * takes whatever has gone longest without reconciling.
 */
const RECONCILE_INDEX = "swap:record:reconcilable";

function parseRecord(raw: string | null): SwapRecord | null {
  if (raw == null) return null;
  try {
    return JSON.parse(raw) as SwapRecord;
  } catch {
    return null;
  }
}

/**
 * Redis-backed swap history for multi-instance Next.js.
 *
 * Records survive a restart or redeploy and are visible to every replica, which
 * is what makes the resume-on-refresh path real: a user mid cross-chain swap
 * during a deploy keeps their record. Retention is TTL-based and differs by
 * outcome (see ACTIVE_RECORD_TTL_MS / TERMINAL_RECORD_TTL_MS).
 *
 * Reads degrade to null when Redis is unreachable; writes throw, because
 * silently losing the record of a swap the user is about to sign is worse than
 * failing the request.
 */
export class RedisSwapRepository implements SwapRepository {
  async create(record: SwapRecord): Promise<void> {
    await this.write(record);
  }

  async get(id: string): Promise<SwapRecord | null> {
    const redis = await ensureRedis();
    if (!redis) return null;
    return parseRecord(await redis.get(key(id)));
  }

  async update(record: SwapRecord): Promise<void> {
    record.updatedAt = Date.now();
    await this.write(record);
  }

  async findByPlanId(planId: string): Promise<SwapRecord | null> {
    return this.findByHandle(planKey(planId));
  }

  async findByOrderId(orderId: string): Promise<SwapRecord | null> {
    return this.findByHandle(orderKey(orderId));
  }

  async listReconcilable(limit = 100): Promise<SwapRecord[]> {
    if (limit <= 0) return [];
    const redis = await ensureRedis();
    if (!redis) return [];

    await redis.zremrangebyscore(RECONCILE_INDEX, 0, Date.now() - ACTIVE_RECORD_TTL_MS);
    const ids = await redis.zrange(RECONCILE_INDEX, 0, limit - 1);
    if (ids.length === 0) return [];

    const rows = await redis.mget(...ids.map(key));
    const out: SwapRecord[] = [];
    const stale: string[] = [];
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i]!;
      const record = parseRecord(rows[i] ?? null);
      // A missing/unreadable record, or one another replica has already settled,
      // would otherwise be re-listed by every sweep from now on.
      if (!record || isTerminal(record.status)) {
        stale.push(id);
        continue;
      }
      out.push(record);
    }
    if (stale.length > 0) await redis.zrem(RECONCILE_INDEX, ...stale);
    return out;
  }

  private async findByHandle(handleKey: string): Promise<SwapRecord | null> {
    const redis = await ensureRedis();
    if (!redis) return null;
    const id = await redis.get(handleKey);
    return id ? this.get(id) : null;
  }

  private async write(record: SwapRecord): Promise<void> {
    const redis = await ensureRedis();
    if (!redis) throw new Error("Redis unavailable for swap repository");

    const terminal = isTerminal(record.status);
    const ttl = terminal ? TERMINAL_RECORD_TTL_MS : ACTIVE_RECORD_TTL_MS;
    const pipeline = redis.multi();
    pipeline.set(key(record.id), JSON.stringify(record), "PX", ttl);
    if (record.providerPlanId) {
      pipeline.set(planKey(record.providerPlanId), record.id, "PX", ttl);
    }
    if (record.providerOrderId) {
      pipeline.set(orderKey(record.providerOrderId), record.id, "PX", ttl);
    }
    if (terminal) pipeline.zrem(RECONCILE_INDEX, record.id);
    else pipeline.zadd(RECONCILE_INDEX, record.updatedAt, record.id);
    // Prune here too, not only in the sweep: the index has no TTL of its own, so
    // a deployment that never schedules a sweep must not grow it without bound.
    pipeline.zremrangebyscore(RECONCILE_INDEX, 0, Date.now() - ACTIVE_RECORD_TTL_MS);
    await pipeline.exec();
  }
}
