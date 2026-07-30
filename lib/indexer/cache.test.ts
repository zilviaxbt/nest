import { afterEach, describe, expect, it, vi } from "vitest";
import { getOrSet, resetMemoryCache } from "@/lib/indexer/cache";

afterEach(() => {
  resetMemoryCache();
  delete process.env.REDIS_URL;
});

describe("getOrSet single-flight", () => {
  it("coalesces concurrent misses for the same key", async () => {
    let calls = 0;
    const fn = vi.fn(async () => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 40));
      return { calls };
    });

    const [a, b] = await Promise.all([
      getOrSet("sf:1", fn, 60_000),
      getOrSet("sf:1", fn, 60_000),
    ]);

    expect(fn).toHaveBeenCalledTimes(1);
    expect(a).toEqual(b);
    expect(calls).toBe(1);
  });

  it("serves from memory on second call", async () => {
    const fn = vi.fn(async () => ({ ok: true }));
    await getOrSet("mem:1", fn, 60_000);
    await getOrSet("mem:1", fn, 60_000);
    expect(fn).toHaveBeenCalledTimes(1);
  });
});
