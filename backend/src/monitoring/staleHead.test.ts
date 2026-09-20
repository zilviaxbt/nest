import { describe, expect, it } from "vitest";

import { CHAIN_HEAD_STALE_SEC, formatHeadAge } from "./MetricsService";

/**
 * The stale-head rule's constants (2026-09-15 incident: a frozen node answers
 * RPC perfectly, so lag rules read "synced" against a five-day-old head; wall
 * clock is the reference that cannot freeze with the node).
 */
describe("stale chain head", () => {
  it("keeps the threshold minutes-scale — never tight enough to page on jitter", () => {
    // ~10 blk/s chain: 300s of head silence is thousands of missing blocks.
    expect(CHAIN_HEAD_STALE_SEC).toBeGreaterThanOrEqual(120);
    expect(CHAIN_HEAD_STALE_SEC).toBeLessThanOrEqual(900);
  });

  it("formats the age human-sized for the alert line", () => {
    expect(formatHeadAge(7 * 60)).toBe("7m");
    expect(formatHeadAge(4 * 3_600 + 12 * 60)).toBe("4h 12m");
    expect(formatHeadAge(2 * 86_400 + 3 * 3_600)).toBe("2d 3h");
    // The incident itself: five days reads as days, unmistakably.
    expect(formatHeadAge(5 * 86_400)).toBe("5d 0h");
  });
});
