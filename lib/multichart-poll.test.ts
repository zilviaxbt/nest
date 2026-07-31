import { describe, expect, it } from "vitest";
import { multiChartPollScale } from "./multichart-poll";

describe("multiChartPollScale", () => {
  it("keeps the normal cadence up to 9 tiles", () => {
    for (const n of [1, 4, 6, 9]) {
      expect(multiChartPollScale(n)).toBe(1);
    }
  });

  it("stretches intervals proportionally past 9 tiles", () => {
    expect(multiChartPollScale(12)).toBeCloseTo(12 / 9);
    expect(multiChartPollScale(16)).toBeCloseTo(16 / 9);
  });

  it("is monotonic non-decreasing", () => {
    let prev = 0;
    for (let n = 1; n <= 32; n++) {
      const s = multiChartPollScale(n);
      expect(s).toBeGreaterThanOrEqual(prev);
      prev = s;
    }
  });

  it("caps the slowdown so charts never effectively freeze", () => {
    expect(multiChartPollScale(100)).toBe(3);
  });

  it("falls back to 1 for junk input", () => {
    expect(multiChartPollScale(NaN)).toBe(1);
    expect(multiChartPollScale(-5)).toBe(1);
  });
});
