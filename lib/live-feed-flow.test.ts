import { describe, expect, it } from "vitest";
import {
  flowFetchLimit,
  LIVE_FEED_MAX_FETCH,
  LIVE_FEED_TABLE_LIMIT,
} from "./live-feed-flow";

/** Must mirror FLOW_WINDOWS in components/live-feed/SwapFlowBar.tsx. */
const FLOW_WINDOW_MS = [
  10_000, // 10S
  60_000, // 1M
  300_000, // 5M
  900_000, // 15M
  1_800_000, // 30M
  3_600_000, // 1H
  14_400_000, // 4H
  86_400_000, // 24H
];

describe("flowFetchLimit", () => {
  it("never fetches fewer rows than the table renders", () => {
    for (const ms of FLOW_WINDOW_MS) {
      expect(flowFetchLimit(ms)).toBeGreaterThanOrEqual(LIVE_FEED_TABLE_LIMIT);
    }
  });

  it("never exceeds the 1,000-row API cap", () => {
    for (const ms of FLOW_WINDOW_MS) {
      expect(flowFetchLimit(ms)).toBeLessThanOrEqual(LIVE_FEED_MAX_FETCH);
    }
    expect(flowFetchLimit(Number.MAX_SAFE_INTEGER)).toBe(LIVE_FEED_MAX_FETCH);
  });

  it("is monotonic — a wider window never fetches fewer trades", () => {
    let prev = 0;
    for (const ms of FLOW_WINDOW_MS) {
      const limit = flowFetchLimit(ms);
      expect(limit).toBeGreaterThanOrEqual(prev);
      prev = limit;
    }
  });

  it("keeps the short windows at the table size (no over-fetch)", () => {
    expect(flowFetchLimit(10_000)).toBe(LIVE_FEED_TABLE_LIMIT);
    expect(flowFetchLimit(60_000)).toBe(LIVE_FEED_TABLE_LIMIT);
  });

  it("uses the full cap only for the widest window", () => {
    expect(flowFetchLimit(86_400_000)).toBe(LIVE_FEED_MAX_FETCH);
    expect(flowFetchLimit(14_400_000)).toBeLessThan(LIVE_FEED_MAX_FETCH);
  });
});
