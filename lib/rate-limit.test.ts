import { afterEach, describe, expect, it } from "vitest";
import { rateLimit, resetMemoryRateLimits } from "@/lib/rate-limit";

afterEach(() => {
  resetMemoryRateLimits();
  delete process.env.REDIS_URL;
});

describe("rateLimit (memory fallback)", () => {
  it("allows up to the limit then blocks", async () => {
    const key = `test:${Math.random()}`;
    expect(await rateLimit(key, 3, 60_000)).toBe(true);
    expect(await rateLimit(key, 3, 60_000)).toBe(true);
    expect(await rateLimit(key, 3, 60_000)).toBe(true);
    expect(await rateLimit(key, 3, 60_000)).toBe(false);
  });

  it("isolates keys", async () => {
    expect(await rateLimit("a", 1, 60_000)).toBe(true);
    expect(await rateLimit("b", 1, 60_000)).toBe(true);
    expect(await rateLimit("a", 1, 60_000)).toBe(false);
  });
});
