import { describe, expect, it } from "vitest";
import { isPriceStale, PRICE_STALE_MS } from "./cache-staleness";

describe("isPriceStale", () => {
  const now = 1_753_900_000_000;

  it("treats never-fetched entries as stale", () => {
    expect(isPriceStale(undefined, now)).toBe(true);
  });

  it("keeps fresh entries", () => {
    expect(isPriceStale(now, now)).toBe(false);
    expect(isPriceStale(now - PRICE_STALE_MS + 1, now)).toBe(false);
  });

  it("expires exactly at the TTL boundary", () => {
    expect(isPriceStale(now - PRICE_STALE_MS, now)).toBe(true);
    expect(isPriceStale(now - PRICE_STALE_MS - 1, now)).toBe(true);
  });

  it("honors a custom TTL", () => {
    expect(isPriceStale(now - 5_000, now, 10_000)).toBe(false);
    expect(isPriceStale(now - 10_000, now, 10_000)).toBe(true);
  });
});
