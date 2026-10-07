import { describe, expect, it } from "vitest";

import { SingleFlightTtlCache } from "./singleFlightTtlCache";

/** A load the test settles by hand, so concurrent callers genuinely overlap. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function make(max = 10, ttl = 5_000) {
  let t = 1_000;
  const cache = new SingleFlightTtlCache<string, number | undefined>(max, ttl, () => t);
  return { cache, tick: (ms: number) => (t += ms) };
}

describe("SingleFlightTtlCache", () => {
  it("serves a second lookup inside the TTL without loading again, and reloads after it", async () => {
    const { cache, tick } = make();
    let loads = 0;
    const load = async () => ++loads;
    expect(await cache.get("a", load)).toBe(1);
    tick(4_999);
    expect(await cache.get("a", load)).toBe(1);
    expect(loads).toBe(1);
    tick(1);
    expect(await cache.get("a", load)).toBe(2);
    expect(loads).toBe(2);
  });

  it("collapses concurrent misses for one key into a single load", async () => {
    const { cache } = make();
    const d = deferred<number>();
    let loads = 0;
    const load = () => {
      loads++;
      return d.promise;
    };
    const all = Promise.all([cache.get("a", load), cache.get("a", load), cache.get("a", load)]);
    // A different key is its own flight, not a joiner.
    const other = cache.get("b", async () => 7);
    d.resolve(42);
    expect(await all).toEqual([42, 42, 42]);
    expect(await other).toBe(7);
    expect(loads).toBe(1);
  });

  it("never caches a failure: every joiner rejects and the next lookup retries", async () => {
    const { cache } = make();
    const d = deferred<number>();
    let loads = 0;
    const failing = () => {
      loads++;
      return d.promise;
    };
    const a = cache.get("a", failing);
    const b = cache.get("a", failing);
    d.reject(new Error("statement timeout"));
    await expect(a).rejects.toThrow("statement timeout");
    await expect(b).rejects.toThrow("statement timeout");
    expect(loads).toBe(1);
    expect(cache.size).toBe(0);
    expect(await cache.get("a", async () => 5)).toBe(5);
  });

  it("turns a synchronous throw into a rejection and frees the slot", async () => {
    const { cache } = make();
    await expect(
      cache.get("a", () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await cache.get("a", async () => 1)).toBe(1);
  });

  it("does not cache undefined, so a not-found answer is re-checked next time", async () => {
    const { cache } = make();
    let loads = 0;
    const load = async () => {
      loads++;
      return undefined;
    };
    expect(await cache.get("missing", load)).toBeUndefined();
    expect(await cache.get("missing", load)).toBeUndefined();
    expect(loads).toBe(2);
  });

  it("stays within its entry cap", async () => {
    const { cache } = make(2);
    for (const k of ["a", "b", "c", "d"]) await cache.get(k, async () => 1);
    expect(cache.size).toBe(2);
  });
});
