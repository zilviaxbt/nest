import { describe, expect, it } from "vitest";

import { CounterRateTracker } from "./counterRate";

/**
 * The null-contract is the fix (ingestRate rendered null right after boot):
 * once a counter value has been seen, observe() must always return a number —
 * 0 while warming, the last computed rate between measurement windows — and
 * null ONLY while the counter itself is absent.
 */
describe("CounterRateTracker", () => {
  const T0 = 1_754_000_000_000;

  it("returns null only while the counter is absent", () => {
    const t = new CounterRateTracker();
    expect(t.observe(null, T0)).toBeNull();
    expect(t.observe(null, T0 + 5_000)).toBeNull();
  });

  it("warms with 0 (never null) on the first counter reading", () => {
    const t = new CounterRateTracker();
    expect(t.observe(1_000, T0)).toBe(0);
    // Window still too short for a measurement: still a number, still 0.
    expect(t.observe(1_010, T0 + 1_000)).toBe(0);
  });

  it("computes a per-minute rate once a full window has elapsed", () => {
    const t = new CounterRateTracker();
    t.observe(1_000, T0);
    // +600 blocks over 6s = 6000/min.
    expect(t.observe(1_600, T0 + 6_000)).toBeCloseTo(6_000);
  });

  it("carries the last computed rate across short windows and rebaselines", () => {
    const t = new CounterRateTracker();
    t.observe(1_000, T0);
    expect(t.observe(1_600, T0 + 6_000)).toBeCloseTo(6_000);
    // 12s: rate refreshed AND baseline re-anchored (rolling span).
    expect(t.observe(2_200, T0 + 12_000)).toBeCloseTo(6_000);
    // 1s after the re-anchor: window too short — the last rate is served, not null/0.
    expect(t.observe(2_210, T0 + 13_000)).toBeCloseTo(6_000);
  });

  it("retains the baseline across a read blip so the rate resumes without re-warming", () => {
    const t = new CounterRateTracker();
    t.observe(1_000, T0);
    expect(t.observe(null, T0 + 2_000)).toBeNull(); // blip: counter absent
    // Reading resumes: measured against the ORIGINAL baseline, not restarted.
    expect(t.observe(1_600, T0 + 6_000)).toBeCloseTo(6_000);
  });

  it("treats a counter decrease as a reset and re-warms at 0", () => {
    const t = new CounterRateTracker();
    t.observe(5_000, T0);
    expect(t.observe(5_600, T0 + 6_000)).toBeCloseTo(6_000);
    // Wiped meta store: total falls. Must not report a bogus negative/stale rate.
    expect(t.observe(10, T0 + 12_000)).toBe(0);
    // ...and it measures fresh from the new anchor.
    expect(t.observe(310, T0 + 15_000)).toBeCloseTo(6_000);
  });
});
