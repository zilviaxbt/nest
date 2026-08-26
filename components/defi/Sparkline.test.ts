import { describe, expect, it } from "vitest";

import { sparkGeometry, type SparkPoint } from "./Sparkline";

/**
 * The honesty rule (owner ruling 2026-08-26): candles exist only for hours
 * that actually traded, so the sparkline must space points by REAL TIME. Even
 * spacing drew a token that traded at 2am and again at 11pm exactly like one
 * that traded two hours running — a smooth line across nine hours of silence.
 */

const HOUR = 3600;
const W = 100;
const H = 32;
/** x of the i-th point in a path string, for readable assertions. */
const xs = (d: string): number[] =>
  [...d.matchAll(/[ML]([\d.]+),/g)].map((m) => Number(m[1]));

describe("sparkGeometry — silence looks like silence", () => {
  it("places a mid-window point by its timestamp, not its index", () => {
    // Traded at hour 0, hour 1, then nothing until hour 10. The middle point
    // belongs near the LEFT edge (1/10 of the window), not at the center.
    const points: SparkPoint[] = [
      { t: 0, v: 1 },
      { t: HOUR, v: 2 },
      { t: 10 * HOUR, v: 3 },
    ];
    const { d, byTime } = sparkGeometry(points, W, H);
    expect(byTime).toBe(true);
    const [first, mid, last] = xs(d);
    expect(first).toBe(2); // pad
    expect(last).toBe(98); // width - pad
    // 1/10 of the 96px inner width ≈ 9.6 + 2 pad ≈ 11.6 — nowhere near 50.
    expect(mid).toBeGreaterThan(9);
    expect(mid).toBeLessThan(14);
  });

  it("spaces evenly-traded hours evenly — the shape stays true both ways", () => {
    const points: SparkPoint[] = [
      { t: 0, v: 1 },
      { t: HOUR, v: 2 },
      { t: 2 * HOUR, v: 3 },
    ];
    const [first, mid, last] = xs(sparkGeometry(points, W, H).d);
    expect(first).toBe(2);
    expect(mid).toBe(50); // dead center, as the even spacing deserves
    expect(last).toBe(98);
  });

  it("falls back to index spacing when timestamps are absent or degenerate", () => {
    // Older payload shapes carry no time field.
    const noTime: SparkPoint[] = [
      { t: Number.NaN, v: 1 },
      { t: Number.NaN, v: 5 },
      { t: Number.NaN, v: 3 },
    ];
    const a = sparkGeometry(noTime, W, H);
    expect(a.byTime).toBe(false);
    expect(xs(a.d)).toEqual([2, 50, 98]);

    // Every point in one bucket: a zero span must never divide.
    const sameTime: SparkPoint[] = [
      { t: HOUR, v: 1 },
      { t: HOUR, v: 2 },
    ];
    const b = sparkGeometry(sameTime, W, H);
    expect(b.byTime).toBe(false);
    expect(xs(b.d).every(Number.isFinite)).toBe(true);
  });

  it("maps value to y with the newest point terminating the path", () => {
    const points: SparkPoint[] = [
      { t: 0, v: 10 },
      { t: HOUR, v: 20 },
    ];
    const { d, last } = sparkGeometry(points, W, H);
    // Higher value sits HIGHER on screen (smaller y).
    const ys = [...d.matchAll(/,([\d.]+)/g)].map((m) => Number(m[1]));
    expect(ys[0]).toBeGreaterThan(ys[1]);
    expect(last.x).toBe(98);
    expect(last.y).toBe(ys[1]);
  });
});
