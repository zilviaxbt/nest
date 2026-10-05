import { describe, expect, it } from "vitest";

import { BoundedTtlCache } from "./boundedTtlCache";

function make(max: number, ttl: number) {
  let t = 1_000;
  const cache = new BoundedTtlCache<string, number>(max, ttl, () => t);
  return { cache, tick: (ms: number) => (t += ms) };
}

describe("BoundedTtlCache", () => {
  it("serves a fresh entry and forgets it once the TTL has passed", () => {
    const { cache, tick } = make(10, 5_000);
    cache.set("a", 1);
    tick(4_999);
    expect(cache.get("a")).toBe(1);
    tick(1);
    expect(cache.get("a")).toBeUndefined();
    expect(cache.size).toBe(0); // stale entries are dropped on read
  });

  it("evicts only the oldest entry when full — never wipes the rest", () => {
    const { cache } = make(3, 60_000);
    cache.set("a", 1);
    cache.set("b", 2);
    cache.set("c", 3);
    cache.set("d", 4); // one over the cap
    expect(cache.size).toBe(3);
    expect(cache.get("a")).toBeUndefined(); // the oldest went
    expect(cache.get("b")).toBe(2); // the rest survived
    expect(cache.get("c")).toBe(3);
    expect(cache.get("d")).toBe(4);
  });

  it("treats a refreshed key as newest, so a hot entry is not the next victim", () => {
    const { cache } = make(3, 60_000);
    cache.set("hub", 1);
    cache.set("x", 2);
    cache.set("y", 3);
    cache.set("hub", 10); // refreshed: moves to the back of the line
    cache.set("z", 4); // evicts x, the true oldest, not hub
    expect(cache.get("hub")).toBe(10);
    expect(cache.get("x")).toBeUndefined();
    expect(cache.get("y")).toBe(3);
    expect(cache.get("z")).toBe(4);
  });

  it("keeps the hot set resident under a long tail far wider than the cap", () => {
    // The production failure: >cap distinct keys per TTL window. The hub key
    // is re-read every few lookups and must keep hitting.
    const { cache } = make(100, 60_000);
    let misses = 0;
    for (let i = 0; i < 10_000; i++) {
      if (cache.get("hub") === undefined) {
        misses++;
        cache.set("hub", 1);
      }
      cache.set(`tail-${i}`, i); // a never-repeated key each round
    }
    expect(misses).toBe(1); // a clear-on-full map would miss ~100 times here
    expect(cache.size).toBe(100);
  });

  it("delete removes an entry so the next read refetches", () => {
    const { cache } = make(10, 60_000);
    cache.set("a", 1);
    expect(cache.delete("a")).toBe(true);
    expect(cache.get("a")).toBeUndefined();
    expect(cache.delete("a")).toBe(false);
  });

  it("rejects a cap below one or a non-positive TTL", () => {
    expect(() => new BoundedTtlCache(0, 1_000)).toThrow();
    expect(() => new BoundedTtlCache(1, 0)).toThrow();
  });
});

describe("BoundedTtlCache.stats", () => {
  it("counts hits, misses, TTL expiries and cap evictions, and can reset", () => {
    let t = 0;
    const cache = new BoundedTtlCache<string, number>(2, 1_000, () => t);
    expect(cache.get("a")).toBeUndefined(); // miss
    cache.set("a", 1);
    expect(cache.get("a")).toBe(1); // hit
    t = 1_000;
    expect(cache.get("a")).toBeUndefined(); // expired → also a miss
    cache.set("a", 1);
    cache.set("b", 2);
    cache.set("c", 3); // evicts a
    expect(cache.stats()).toEqual({ hits: 1, misses: 2, expired: 1, evictions: 1, size: 2 });
    expect(cache.stats(true).hits).toBe(1);
    expect(cache.stats()).toEqual({ hits: 0, misses: 0, expired: 0, evictions: 0, size: 2 });
  });
});
