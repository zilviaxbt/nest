/**
 * Verifies the `localOnly` getOrSet option: flight keys that exist purely to
 * coalesce in-process misses must not spend two Redis commands per miss on an
 * L2 write another instance will almost never read within the 5s TTL.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { getOrSet, resetMemoryCache } from "@/lib/indexer/cache";

const { redisOps } = vi.hoisted(() => ({
  redisOps: { get: 0, set: 0 },
}));

vi.mock("@/lib/redis", () => ({
  isRedisConfigured: () => true,
  ensureRedis: async () => ({
    status: "ready",
    get: async () => {
      redisOps.get += 1;
      return null;
    },
    set: async () => {
      redisOps.set += 1;
      return "OK";
    },
    del: async () => 1,
  }),
  getRedis: () => null,
  closeRedis: async () => {},
}));

afterEach(() => {
  resetMemoryCache();
  redisOps.get = 0;
  redisOps.set = 0;
});

describe("getOrSet localOnly", () => {
  it("skips Redis L2 reads and writes for localOnly keys", async () => {
    const value = await getOrSet("flight:a", async () => ({ ok: true }), 5_000, {
      localOnly: true,
    });

    expect(value).toEqual({ ok: true });
    expect(redisOps.get).toBe(0);
    expect(redisOps.set).toBe(0);
  });

  it("still uses Redis L2 by default", async () => {
    await getOrSet("normal:a", async () => ({ ok: true }), 5_000);

    expect(redisOps.get).toBe(1);
    expect(redisOps.set).toBe(1);
  });

  it("still coalesces concurrent localOnly misses in-process", async () => {
    const fn = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return 42;
    });

    const [a, b] = await Promise.all([
      getOrSet("flight:c", fn, 5_000, { localOnly: true }),
      getOrSet("flight:c", fn, 5_000, { localOnly: true }),
    ]);

    expect(a).toBe(42);
    expect(b).toBe(42);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("serves localOnly values from L1 on subsequent calls", async () => {
    const fn = vi.fn(async () => "v");
    await getOrSet("flight:d", fn, 5_000, { localOnly: true });
    await getOrSet("flight:d", fn, 5_000, { localOnly: true });

    expect(fn).toHaveBeenCalledTimes(1);
    expect(redisOps.get).toBe(0);
  });
});
