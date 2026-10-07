import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RateLimiter } from "./concurrency";

describe("RateLimiter.pause (the shared 429 cooldown)", () => {
  const T = 1_800_000_000_000;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Acquire `n` slots concurrently and return when each was granted, relative to T. */
  async function grants(limiter: RateLimiter, n: number, advanceMs: number): Promise<number[]> {
    const at: number[] = [];
    const all = Promise.all(
      Array.from({ length: n }, () => limiter.acquire().then(() => at.push(Date.now() - T))),
    );
    await vi.advanceTimersByTimeAsync(advanceMs);
    await all;
    return at;
  }

  it("grants no slot until the pause ends, then paces evenly again", async () => {
    const limiter = new RateLimiter(10, 1); // one slot per 100ms
    limiter.pause(1_000);
    expect(await grants(limiter, 3, 2_000)).toEqual([1_000, 1_100, 1_200]);
  });

  it("never pulls a reserved slot earlier: a pause shorter than the queue changes nothing", async () => {
    const limiter = new RateLimiter(1, 1); // one slot per second
    const at: number[] = [];
    const stamp = () => {
      at.push(Date.now() - T);
    };
    // After idle the burst allowance grants two at once; the third waits a second.
    const queue = [limiter.acquire().then(stamp), limiter.acquire().then(stamp), limiter.acquire().then(stamp)];
    limiter.pause(500);
    queue.push(limiter.acquire().then(stamp)); // still after the queue, not at the pause's end
    await vi.advanceTimersByTimeAsync(5_000);
    await Promise.all(queue);
    expect(at).toEqual([0, 0, 1_000, 2_000]);
  });

  it("treats a negative pause as none", async () => {
    const limiter = new RateLimiter(10, 1);
    limiter.pause(-5_000);
    expect(await grants(limiter, 1, 0)).toEqual([0]);
  });
});
