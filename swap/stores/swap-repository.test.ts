import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NestSwapStatus } from "../domain/swap-status";
import type { SwapRecord } from "../domain/types";
import { RedisSwapRepository } from "./redis-swap-repository";
import { ACTIVE_RECORD_TTL_MS, InMemorySwapRepository } from "./swap-repository";

/**
 * Minimal in-process stand-in for the subset of ioredis the repository uses.
 * `advance` moves its clock only, so TTL expiry can be exercised without
 * sleeping; it is deliberately separate from the store instance so a "restart"
 * is just a new repository pointed at the same data.
 */
class FakeRedis {
  private strings = new Map<string, { value: string; expiresAt: number }>();
  private zsets = new Map<string, Map<string, number>>();
  private skewMs = 0;

  advance(ms: number): void {
    this.skewMs += ms;
  }

  private now(): number {
    return Date.now() + this.skewMs;
  }

  private live(key: string): string | null {
    const entry = this.strings.get(key);
    if (!entry) return null;
    if (this.now() >= entry.expiresAt) {
      this.strings.delete(key);
      return null;
    }
    return entry.value;
  }

  private zset(key: string): Map<string, number> {
    let z = this.zsets.get(key);
    if (!z) {
      z = new Map();
      this.zsets.set(key, z);
    }
    return z;
  }

  async get(key: string): Promise<string | null> {
    return this.live(key);
  }

  async mget(...keys: string[]): Promise<(string | null)[]> {
    return keys.map((k) => this.live(k));
  }

  async set(key: string, value: string, _px: string, ttl: number): Promise<"OK"> {
    this.strings.set(key, { value, expiresAt: this.now() + Number(ttl) });
    return "OK";
  }

  async zadd(key: string, score: number, member: string): Promise<number> {
    this.zset(key).set(member, Number(score));
    return 1;
  }

  async zrem(key: string, ...members: string[]): Promise<number> {
    const z = this.zset(key);
    let removed = 0;
    for (const m of members) if (z.delete(m)) removed++;
    return removed;
  }

  async zrange(key: string, start: number, stop: number): Promise<string[]> {
    const sorted = [...this.zset(key).entries()].sort((a, b) => a[1] - b[1]);
    return sorted.slice(start, stop + 1).map(([member]) => member);
  }

  async zremrangebyscore(key: string, min: number, max: number): Promise<number> {
    const z = this.zset(key);
    let removed = 0;
    for (const [member, score] of z) {
      if (score >= min && score <= max) {
        z.delete(member);
        removed++;
      }
    }
    return removed;
  }

  multi(): FakeMulti {
    return new FakeMulti(this);
  }
}

class FakeMulti {
  private ops: Array<() => Promise<unknown>> = [];

  constructor(private readonly redis: FakeRedis) {}

  set(key: string, value: string, px: string, ttl: number): this {
    this.ops.push(() => this.redis.set(key, value, px, ttl));
    return this;
  }

  zadd(key: string, score: number, member: string): this {
    this.ops.push(() => this.redis.zadd(key, score, member));
    return this;
  }

  zrem(key: string, ...members: string[]): this {
    this.ops.push(() => this.redis.zrem(key, ...members));
    return this;
  }

  zremrangebyscore(key: string, min: number, max: number): this {
    this.ops.push(() => this.redis.zremrangebyscore(key, min, max));
    return this;
  }

  async exec(): Promise<[Error | null, unknown][]> {
    const out: [Error | null, unknown][] = [];
    for (const op of this.ops) out.push([null, await op()]);
    return out;
  }
}

let fake: FakeRedis | null = null;

vi.mock("@/lib/redis", () => ({
  ensureRedis: async () => fake,
  isRedisConfigured: () => true,
}));

const WALLET = "0x1111111111111111111111111111111111111111";

function makeRecord(overrides: Partial<SwapRecord> = {}): SwapRecord {
  const now = Date.now();
  return {
    id: "swap-1",
    provider: "UNISWAP",
    quoteId: "quote-1",
    correlationId: "corr",
    walletAddress: WALLET,
    recipient: WALLET,
    tokenInChainId: 4663,
    tokenOutChainId: 4663,
    tokenIn: "0x020bfc650a365f8bb26819deaabf3e21291018b4",
    tokenOut: "0x0000000000000000000000000000000000000000",
    quotedAmountIn: "1000",
    quotedAmountOut: "500",
    routeKind: "CLASSIC",
    feeMode: "NO_FEE",
    feeBps: 0,
    status: "SOURCE_TRANSACTION_SUBMITTED",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe("RedisSwapRepository", () => {
  beforeEach(() => {
    fake = new FakeRedis();
  });

  it("survives a restart: a fresh repository reads a record written by the old one", async () => {
    await new RedisSwapRepository().create(
      makeRecord({ sourceTransactionHash: `0x${"ab".repeat(32)}` })
    );

    // A new instance is exactly what a redeploy or a second replica gets.
    const afterRestart = await new RedisSwapRepository().get("swap-1");
    expect(afterRestart?.status).toBe("SOURCE_TRANSACTION_SUBMITTED" satisfies NestSwapStatus);
    expect(afterRestart?.sourceTransactionHash).toBe(`0x${"ab".repeat(32)}`);
    expect(afterRestart?.walletAddress).toBe(WALLET);
  });

  it("returns null for an unknown id", async () => {
    expect(await new RedisSwapRepository().get("nope")).toBeNull();
  });

  it("persists updates and stamps updatedAt", async () => {
    const repo = new RedisSwapRepository();
    const staleUpdatedAt = Date.now() - 60_000;
    const record = makeRecord({ updatedAt: staleUpdatedAt });
    await repo.create(record);

    record.status = "COMPLETED";
    record.actualAmountOut = "499";
    await repo.update(record);

    const stored = await repo.get("swap-1");
    expect(stored?.status).toBe("COMPLETED");
    expect(stored?.actualAmountOut).toBe("499");
    expect(stored!.updatedAt).toBeGreaterThan(staleUpdatedAt);
    // The caller's copy is stamped too — `retireAbandoned` reads it off the
    // record it was handed, not off a re-read.
    expect(record.updatedAt).toBe(stored!.updatedAt);
  });

  it("finds a record by its provider plan and order handles", async () => {
    const repo = new RedisSwapRepository();
    await repo.create(makeRecord({ id: "swap-plan", providerPlanId: "plan-9" }));
    await repo.create(makeRecord({ id: "swap-order", providerOrderId: "order-9" }));

    expect((await repo.findByPlanId("plan-9"))?.id).toBe("swap-plan");
    expect((await repo.findByOrderId("order-9"))?.id).toBe("swap-order");
    expect(await repo.findByPlanId("missing")).toBeNull();
    expect(await repo.findByOrderId("missing")).toBeNull();
  });

  it("indexes a plan handle written after creation", async () => {
    const repo = new RedisSwapRepository();
    const record = makeRecord({ id: "swap-late-plan" });
    await repo.create(record);

    record.providerPlanId = "plan-late";
    await repo.update(record);

    expect((await repo.findByPlanId("plan-late"))?.id).toBe("swap-late-plan");
  });

  it("lists only non-terminal records, least recently updated first", async () => {
    const repo = new RedisSwapRepository();
    const base = Date.now();
    await repo.create(makeRecord({ id: "old", updatedAt: base - 30_000 }));
    await repo.create(makeRecord({ id: "new", updatedAt: base - 1_000 }));
    await repo.create(makeRecord({ id: "done", status: "COMPLETED", updatedAt: base - 20_000 }));

    expect((await repo.listReconcilable()).map((r) => r.id)).toEqual(["old", "new"]);
  });

  it("drops a record from the sweep index once it goes terminal", async () => {
    const repo = new RedisSwapRepository();
    const record = makeRecord();
    await repo.create(record);
    expect(await repo.listReconcilable()).toHaveLength(1);

    record.status = "COMPLETED";
    await repo.update(record);

    expect(await repo.listReconcilable()).toEqual([]);
    // Terminal records are still readable — a user may refresh to see the result.
    expect((await repo.get("swap-1"))?.status).toBe("COMPLETED");
  });

  it("honours the limit", async () => {
    const repo = new RedisSwapRepository();
    for (let i = 0; i < 5; i++) {
      await repo.create(makeRecord({ id: `swap-${i}`, updatedAt: Date.now() - (5 - i) * 1_000 }));
    }
    expect(await repo.listReconcilable(2)).toHaveLength(2);
    expect(await repo.listReconcilable(0)).toEqual([]);
  });

  it("prunes index entries whose record has expired", async () => {
    const repo = new RedisSwapRepository();
    await repo.create(makeRecord());
    expect(await repo.listReconcilable()).toHaveLength(1);

    fake!.advance(ACTIVE_RECORD_TTL_MS + 1_000);

    expect(await repo.listReconcilable()).toEqual([]);
    expect(await repo.get("swap-1")).toBeNull();
  });

  it("keeps a terminal record readable past the active retention window", async () => {
    const repo = new RedisSwapRepository();
    const record = makeRecord({ status: "COMPLETED" });
    await repo.create(record);

    fake!.advance(ACTIVE_RECORD_TTL_MS + 1_000);

    expect((await repo.get("swap-1"))?.status).toBe("COMPLETED");
  });

  it("fails the write rather than silently losing a swap when Redis is down", async () => {
    fake = null;
    await expect(new RedisSwapRepository().create(makeRecord())).rejects.toThrow(
      /Redis unavailable/
    );
    expect(await new RedisSwapRepository().get("swap-1")).toBeNull();
    expect(await new RedisSwapRepository().listReconcilable()).toEqual([]);
  });
});

describe("InMemorySwapRepository", () => {
  it("caps the number of retained records", async () => {
    const repo = new InMemorySwapRepository();
    for (let i = 0; i < 6_000; i++) {
      await repo.create(makeRecord({ id: `swap-${i}` }));
    }
    const held = await repo.listReconcilable(10_000);
    expect(held.length).toBeLessThanOrEqual(5_001);
    // The newest record is the one someone is actually mid-swap on.
    expect(await repo.get("swap-5999")).not.toBeNull();
  });

  it("evicts settled records before in-flight ones", async () => {
    const repo = new InMemorySwapRepository();
    for (let i = 0; i < 5_000; i++) {
      await repo.create(makeRecord({ id: `done-${i}`, status: "COMPLETED" }));
    }
    for (let i = 0; i < 200; i++) {
      await repo.create(makeRecord({ id: `live-${i}` }));
    }

    expect(await repo.listReconcilable(10_000)).toHaveLength(200);
  });
});
