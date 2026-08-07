import { describe, expect, it } from "vitest";
import { feedAgeReadout } from "./WidgetDataAge";

/**
 * Stale-simulation test for the widget data-age tick (docs/AURORA.md → WAVE 3
 * acceptance: "every live widget shows a truthful data-age tick"). The React
 * shell is a 1s clock around this pure decision.
 */
describe("feedAgeReadout", () => {
  const NOW = 1_754_000_000_000;

  it("shows the em dash before any payload lands (numbers never skeleton)", () => {
    expect(feedAgeReadout(null, null, 60_000)).toEqual({ text: "—", stale: false });
    expect(feedAgeReadout(NOW, null, 60_000)).toEqual({ text: "—", stale: false });
    expect(feedAgeReadout(null, NOW, 60_000)).toEqual({ text: "—", stale: false });
  });

  it("counts mono seconds inside the budget", () => {
    expect(feedAgeReadout(NOW, NOW, 60_000)).toEqual({ text: "0s", stale: false });
    expect(feedAgeReadout(NOW, NOW - 2_000, 60_000)).toEqual({ text: "2s", stale: false });
    expect(feedAgeReadout(NOW, NOW - 14_499, 60_000)).toEqual({ text: "14s", stale: false });
  });

  it("clamps a future stamp (clock skew) to 0s instead of a negative age", () => {
    expect(feedAgeReadout(NOW, NOW + 5_000, 60_000)).toEqual({ text: "0s", stale: false });
  });

  it("switches to minutes then hours for slow feeds still inside budget", () => {
    expect(feedAgeReadout(NOW, NOW - 90_000, 720_000)).toEqual({ text: "1m", stale: false });
    expect(feedAgeReadout(NOW, NOW - 11 * 60_000, 720_000)).toEqual({ text: "11m", stale: false });
    expect(feedAgeReadout(NOW, NOW - 2 * 3_600_000, 3 * 3_600_000)).toEqual({
      text: "2h",
      stale: false,
    });
  });

  it("reads stale in the first millisecond past the declared budget", () => {
    // Exactly at budget is still fresh (and 60s rolls to the minutes unit)…
    expect(feedAgeReadout(NOW, NOW - 60_000, 60_000)).toEqual({ text: "1m", stale: false });
    // …one millisecond past it is stale.
    expect(feedAgeReadout(NOW, NOW - 60_001, 60_000)).toEqual({ text: "stale", stale: true });
    expect(feedAgeReadout(NOW, NOW - 59_999, 60_000)).toEqual({ text: "59s", stale: false });
  });

  it("simulates a feed going quiet: fresh → counting → stale, no intermediate lies", () => {
    const budget = 45_000;
    const fetched = NOW;
    const readouts = [0, 1_000, 30_000, 45_000, 45_001, 300_000].map(
      (elapsed) => feedAgeReadout(fetched + elapsed, fetched, budget)
    );
    expect(readouts.map((r) => r.text)).toEqual(["0s", "1s", "30s", "45s", "stale", "stale"]);
    expect(readouts.map((r) => r.stale)).toEqual([false, false, false, false, true, true]);
  });
});
