import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LogoCache } from "@/lib/dexscreener-logo";

describe("LogoCache", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps positive entries forever", () => {
    const cache = new LogoCache(10, 1_000);
    cache.set("0xAAA", "https://img.example/logo.png");

    vi.advanceTimersByTime(1_000_000);
    expect(cache.get("0xaaa")).toBe("https://img.example/logo.png");
    expect(cache.has("0xAAA")).toBe(true);
  });

  it("expires negative entries after the TTL so late logos can surface", () => {
    const cache = new LogoCache(10, 1_000);
    cache.set("0xbbb", null);

    // Fresh miss: known-null, callers must not re-fetch.
    expect(cache.get("0xbbb")).toBeNull();
    expect(cache.has("0xbbb")).toBe(true);

    // Past TTL: unknown again, eligible for a re-check.
    vi.advanceTimersByTime(1_001);
    expect(cache.get("0xbbb")).toBeUndefined();
    expect(cache.has("0xbbb")).toBe(false);
  });

  it("distinguishes fresh miss (null) from never-checked (undefined)", () => {
    const cache = new LogoCache();
    expect(cache.get("0xccc")).toBeUndefined();
    cache.set("0xccc", null);
    expect(cache.get("0xccc")).toBeNull();
  });

  it("is case-insensitive on addresses", () => {
    const cache = new LogoCache();
    cache.set("0xAbCd", "https://img.example/x.png");
    expect(cache.get("0xabcd")).toBe("https://img.example/x.png");
    expect(cache.get("0xABCD")).toBe("https://img.example/x.png");
  });

  it("caps its size by evicting oldest-inserted entries", () => {
    const cache = new LogoCache(3, 1_000);
    cache.set("0x1", "a");
    cache.set("0x2", "b");
    cache.set("0x3", "c");
    cache.set("0x4", "d");

    expect(cache.size).toBe(3);
    expect(cache.get("0x1")).toBeUndefined(); // oldest evicted
    expect(cache.get("0x4")).toBe("d");
  });

  it("does not evict when overwriting an existing key at the cap", () => {
    const cache = new LogoCache(2, 1_000);
    cache.set("0x1", "a");
    cache.set("0x2", "b");
    cache.set("0x1", "a2"); // update in place — no eviction needed

    expect(cache.size).toBe(2);
    expect(cache.get("0x2")).toBe("b");
    expect(cache.get("0x1")).toBe("a2");
  });
});
