import { describe, expect, it } from "vitest";

import {
  LAUNCH_RECEIPT_CRITERIA,
  launchDetectionLatencySec,
  launchDetectionStats,
} from "./launchReceipts";

const BLOCK_TS = 1_800_000_000;

describe("launchDetectionLatencySec", () => {
  it("measures block timestamp to our first write, in whole seconds", () => {
    expect(launchDetectionLatencySec({ blockTs: BLOCK_TS, firstSeenMs: (BLOCK_TS + 6) * 1000 })).toBe(6);
    // 6.4s rounds to 6 — the chain gives second granularity, so we never
    // print a decimal we cannot stand behind.
    expect(launchDetectionLatencySec({ blockTs: BLOCK_TS, firstSeenMs: (BLOCK_TS + 6) * 1000 + 400 })).toBe(6);
  });

  it("returns null for an unstamped row — historical launches never get a synthetic receipt", () => {
    expect(launchDetectionLatencySec({ blockTs: BLOCK_TS, firstSeenMs: null })).toBeNull();
    expect(launchDetectionLatencySec({ blockTs: BLOCK_TS, firstSeenMs: undefined })).toBeNull();
    expect(launchDetectionLatencySec({ blockTs: BLOCK_TS, firstSeenMs: 0 })).toBeNull();
  });

  it("refuses an impossible negative latency instead of clamping it to an instant claim", () => {
    // Box clock behind the sequencer: publish nothing, never "0s".
    expect(launchDetectionLatencySec({ blockTs: BLOCK_TS, firstSeenMs: (BLOCK_TS - 5) * 1000 })).toBeNull();
  });

  it("refuses catch-up writes — a gap replay is not a detection time", () => {
    expect(launchDetectionLatencySec({ blockTs: BLOCK_TS, firstSeenMs: (BLOCK_TS + 120) * 1000 })).toBe(120);
    expect(launchDetectionLatencySec({ blockTs: BLOCK_TS, firstSeenMs: (BLOCK_TS + 121) * 1000 })).toBeNull();
    expect(launchDetectionLatencySec({ blockTs: BLOCK_TS, firstSeenMs: (BLOCK_TS + 9 * 3600) * 1000 })).toBeNull();
  });
});

describe("launchDetectionStats", () => {
  const stamped = (offsetSec: number) => ({ ts: BLOCK_TS, firstSeenMs: (BLOCK_TS + offsetSec) * 1000 });

  it("computes percentiles over live detections and discloses everything it dropped", () => {
    const stats = launchDetectionStats([
      stamped(4), stamped(5), stamped(6), stamped(7), stamped(30),
      stamped(6_000), // catch-up
      { ts: BLOCK_TS, firstSeenMs: null }, // historical
      { ts: BLOCK_TS, firstSeenMs: null },
    ]);
    expect(stats).toMatchObject({ sampled: 5, excludedCatchUp: 1, unstamped: 2 });
    expect(stats.p50Sec).toBe(6);
    expect(stats.p95Sec).toBe(30);
  });

  it("reports null percentiles rather than inventing one from an empty sample", () => {
    expect(launchDetectionStats([])).toMatchObject({ sampled: 0, p50Sec: null, p95Sec: null });
    expect(launchDetectionStats([{ ts: BLOCK_TS, firstSeenMs: null }])).toMatchObject({
      sampled: 0, unstamped: 1, p50Sec: null, p95Sec: null,
    });
  });

  it("a single sample is its own p50 and p95", () => {
    expect(launchDetectionStats([stamped(9)])).toMatchObject({ sampled: 1, p50Sec: 9, p95Sec: 9 });
  });
});

describe("published criteria", () => {
  it("states what the number measures, and that it is never backfilled", () => {
    expect(LAUNCH_RECEIPT_CRITERIA).toEqual({
      maxLiveSec: 120,
      measures: "block timestamp to first write in our database",
      granularitySec: 1,
      backfilled: false,
    });
  });
});
