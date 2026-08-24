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

  it("refuses a SUB-SECOND negative too — rounding must not launder skew into '0s'", () => {
    // Math.round(-0.4) is -0 and `-0 < 0` is false, so rounding before the
    // guard published "indexed 0s" off a 400ms clock disagreement.
    expect(launchDetectionLatencySec({ blockTs: BLOCK_TS, firstSeenMs: BLOCK_TS * 1000 - 400 })).toBeNull();
    expect(launchDetectionLatencySec({ blockTs: BLOCK_TS, firstSeenMs: BLOCK_TS * 1000 - 1 })).toBeNull();
    // Exactly on the block second is a real zero and still reads as 0s.
    expect(launchDetectionLatencySec({ blockTs: BLOCK_TS, firstSeenMs: BLOCK_TS * 1000 })).toBe(0);
  });

  it("refuses catch-up writes — a gap replay is not a detection time", () => {
    expect(launchDetectionLatencySec({ blockTs: BLOCK_TS, firstSeenMs: (BLOCK_TS + 120) * 1000 })).toBe(120);
    expect(launchDetectionLatencySec({ blockTs: BLOCK_TS, firstSeenMs: (BLOCK_TS + 121) * 1000 })).toBeNull();
    expect(launchDetectionLatencySec({ blockTs: BLOCK_TS, firstSeenMs: (BLOCK_TS + 9 * 3600) * 1000 })).toBeNull();
  });
});

describe("launchDetectionStats", () => {
  const stamped = (offsetSec: number) => ({ ts: BLOCK_TS, firstSeenMs: (BLOCK_TS + offsetSec) * 1000 });

  const manyAt = (sec: number, n: number) => Array.from({ length: n }, () => stamped(sec));

  it("computes percentiles over live detections and discloses everything it dropped", () => {
    const stats = launchDetectionStats([
      ...manyAt(6, 20),
      stamped(6_000), // catch-up write
      { ts: BLOCK_TS, firstSeenMs: BLOCK_TS * 1000 - 5_000 }, // clock skew
      { ts: BLOCK_TS, firstSeenMs: null }, // historical
      { ts: BLOCK_TS, firstSeenMs: null },
    ]);
    expect(stats).toMatchObject({
      sampled: 20, excludedCatchUp: 1, excludedUnusable: 1, unstamped: 2,
    });
    expect(stats.p50Sec).toBe(6);
  });

  it("keeps catch-up writes and unusable stamps in SEPARATE buckets", () => {
    // A later write is a fact about us being slow; an impossible latency is a
    // fact about our clock. Merging them would hide the second one.
    const stats = launchDetectionStats([
      stamped(6_000),
      { ts: BLOCK_TS, firstSeenMs: BLOCK_TS * 1000 - 400 },
    ]);
    expect(stats).toMatchObject({ excludedCatchUp: 1, excludedUnusable: 1, sampled: 0 });
  });

  it("withholds p95 below the minimum sample — max() is not a tail statistic", () => {
    const small = launchDetectionStats([stamped(4), stamped(5), stamped(90)]);
    expect(small).toMatchObject({ sampled: 3, p50Sec: 5, p95Sec: null });
    // At n=20 the nearest-rank p95 is the 19th smallest, so a single outlier
    // correctly does NOT move it — the tail must be real to be reported.
    const oneOutlier = launchDetectionStats([...manyAt(5, 19), stamped(90)]);
    expect(oneOutlier).toMatchObject({ sampled: 20, p95Sec: 5 });
    const realTail = launchDetectionStats([...manyAt(5, 18), stamped(90), stamped(90)]);
    expect(realTail).toMatchObject({ sampled: 20, p95Sec: 90 });
  });

  it("reports null percentiles rather than inventing one from an empty sample", () => {
    expect(launchDetectionStats([])).toMatchObject({ sampled: 0, p50Sec: null, p95Sec: null });
    expect(launchDetectionStats([{ ts: BLOCK_TS, firstSeenMs: null }])).toMatchObject({
      sampled: 0, unstamped: 1, p50Sec: null, p95Sec: null,
    });
  });

  it("carries the truncation flag so a capped window never reads as the whole period", () => {
    expect(launchDetectionStats([stamped(5)]).truncated).toBe(false);
    expect(launchDetectionStats([stamped(5)], { truncated: true }).truncated).toBe(true);
  });
});

describe("published criteria", () => {
  it("states what the number measures, and that it is never backfilled", () => {
    expect(LAUNCH_RECEIPT_CRITERIA).toEqual({
      maxLiveSec: 120,
      measures: "block timestamp to first write in our database",
      granularitySec: 1,
      backfilled: false,
      minP95Sample: 20,
    });
  });
});
