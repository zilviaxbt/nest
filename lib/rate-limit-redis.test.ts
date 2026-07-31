/**
 * Redis-path tests for the sliding-window limiter, against a scripted fake that
 * mirrors the Lua script's semantics as ONE synchronous (hence atomic) step.
 * The old two-pipeline implementation interleaved a read and an add across an
 * await, so every concurrent request saw the same count and all were admitted;
 * these tests pin the atomic behaviour: exactly N admitted per window.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { rateLimit, resetMemoryRateLimits } from "@/lib/rate-limit";

const { fakeRedis } = vi.hoisted(() => {
  class FakeAtomicRedis {
    status = "ready";
    zsets = new Map<string, Map<string, number>>();
    definedCommands = 0;

    /**
     * Emulates ioredis defineCommand by attaching a method that performs the
     * script's zremrangebyscore + zcard + conditional zadd atomically.
     */
    defineCommand(name: string, _opts: { numberOfKeys: number; lua: string }): void {
      this.definedCommands += 1;
      (this as unknown as Record<string, unknown>)[name] = (
        key: string,
        windowStart: number,
        limit: number,
        now: number,
        member: string,
        _windowMs: number,
      ): Promise<number> => {
        const z = this.zsets.get(key) ?? new Map<string, number>();
        for (const [m, score] of z) {
          if (score <= Number(windowStart)) z.delete(m);
        }
        let allowed = 0;
        if (z.size < Number(limit)) {
          z.set(member, Number(now));
          allowed = 1;
        }
        this.zsets.set(key, z);
        return Promise.resolve(allowed);
      };
    }
  }
  return { fakeRedis: new FakeAtomicRedis() };
});

vi.mock("@/lib/redis", () => ({
  isRedisConfigured: () => true,
  ensureRedis: async () => fakeRedis,
  getRedis: () => fakeRedis,
  closeRedis: async () => {},
}));

afterEach(() => {
  fakeRedis.zsets.clear();
  resetMemoryRateLimits();
  vi.useRealTimers();
});

describe("rateLimit (redis Lua path)", () => {
  it("admits exactly N under concurrent fire", async () => {
    const results = await Promise.all(
      Array.from({ length: 25 }, () => rateLimit("burst", 10, 60_000)),
    );

    expect(results.filter(Boolean)).toHaveLength(10);
    // All hits landed in the shared sorted set — nothing leaked to memory fallback.
    expect(fakeRedis.zsets.get("rl:burst")?.size).toBe(10);
  });

  it("frees quota once the window slides past old hits", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));

    expect(await rateLimit("slide", 2, 1_000)).toBe(true);
    expect(await rateLimit("slide", 2, 1_000)).toBe(true);
    expect(await rateLimit("slide", 2, 1_000)).toBe(false);

    vi.advanceTimersByTime(1_001);
    expect(await rateLimit("slide", 2, 1_000)).toBe(true);
  });

  it("isolates keys", async () => {
    expect(await rateLimit("iso:a", 1, 60_000)).toBe(true);
    expect(await rateLimit("iso:b", 1, 60_000)).toBe(true);
    expect(await rateLimit("iso:a", 1, 60_000)).toBe(false);
  });

  it("defines the script on the client only once", async () => {
    await rateLimit("once", 5, 60_000);
    await rateLimit("once", 5, 60_000);
    await rateLimit("once", 5, 60_000);
    expect(fakeRedis.definedCommands).toBe(1);
  });
});
