import { describe, expect, it } from "vitest";

import { foldSmall, squarify, type TreemapRect } from "./treemap";

const area = (r: TreemapRect) => r.w * r.h;

function assertCoversBox(rects: TreemapRect[], width: number, height: number): void {
  const total = rects.reduce((s, r) => s + area(r), 0);
  expect(total).toBeCloseTo(width * height, 6);
  for (const r of rects) {
    expect(r.x).toBeGreaterThanOrEqual(-1e-9);
    expect(r.y).toBeGreaterThanOrEqual(-1e-9);
    expect(r.x + r.w).toBeLessThanOrEqual(width + 1e-9);
    expect(r.y + r.h).toBeLessThanOrEqual(height + 1e-9);
  }
}

function assertNoOverlap(rects: TreemapRect[]): void {
  for (let i = 0; i < rects.length; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      const a = rects[i];
      const b = rects[j];
      const xOverlap = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
      const yOverlap = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
      // Shared edges are fine; shared area is not.
      expect(Math.max(0, xOverlap) * Math.max(0, yOverlap)).toBeLessThan(1e-9);
    }
  }
}

describe("squarify", () => {
  it("keeps area proportional to value, covering the box without overlap", () => {
    const items = [
      { key: "a", value: 6 },
      { key: "b", value: 6 },
      { key: "c", value: 4 },
      { key: "d", value: 3 },
      { key: "e", value: 2 },
      { key: "f", value: 2 },
      { key: "g", value: 1 },
    ];
    const rects = squarify(items, 600, 400);
    expect(rects).toHaveLength(items.length);
    assertCoversBox(rects, 600, 400);
    assertNoOverlap(rects);
    const total = items.reduce((s, i) => s + i.value, 0);
    for (const r of rects) {
      const item = items.find((i) => i.key === r.key)!;
      expect(area(r)).toBeCloseTo((item.value / total) * 600 * 400, 4);
    }
  });

  it("lays a single item as the whole box", () => {
    expect(squarify([{ key: "only", value: 42 }], 10, 5)).toEqual([
      { key: "only", value: 42, x: 0, y: 0, w: 10, h: 5 },
    ]);
  });

  it("handles equal values in a square box without degenerate slivers", () => {
    const rects = squarify(
      Array.from({ length: 4 }, (_, i) => ({ key: `t${i}`, value: 1 })),
      100,
      100,
    );
    assertCoversBox(rects, 100, 100);
    assertNoOverlap(rects);
    // Four equal tiles in a square squarify into quarters — aspect ratio 1.
    for (const r of rects) expect(r.w / r.h).toBeCloseTo(1, 6);
  });

  it("drops non-positive and non-finite values, and survives empty input", () => {
    expect(squarify([], 10, 10)).toEqual([]);
    expect(
      squarify(
        [
          { key: "zero", value: 0 },
          { key: "neg", value: -5 },
          { key: "nan", value: Number.NaN },
        ],
        10,
        10,
      ),
    ).toEqual([]);
    const rects = squarify(
      [
        { key: "ok", value: 3 },
        { key: "zero", value: 0 },
      ],
      10,
      10,
    );
    expect(rects.map((r) => r.key)).toEqual(["ok"]);
    assertCoversBox(rects, 10, 10);
  });

  it("produces squarer tiles than a naive slice layout on a known-bad case", () => {
    // The canonical squarify demonstration set. A slice layout gives the
    // smallest item aspect ratio 6/... extremely elongated; squarified keeps
    // every tile's aspect under 4.
    const rects = squarify(
      [
        { key: "a", value: 6 },
        { key: "b", value: 6 },
        { key: "c", value: 4 },
        { key: "d", value: 3 },
        { key: "e", value: 2 },
        { key: "f", value: 2 },
        { key: "g", value: 1 },
      ],
      600,
      400,
    );
    for (const r of rects) {
      const aspect = Math.max(r.w / r.h, r.h / r.w);
      expect(aspect).toBeLessThan(4);
    }
  });
});

describe("foldSmall", () => {
  it("folds sub-threshold items into one Other bucket", () => {
    const { kept, other } = foldSmall(
      [
        { key: "big", value: 97 },
        { key: "dust1", value: 0.5 },
        { key: "dust2", value: 0.5 },
        { key: "mid", value: 2 },
      ],
      0.01,
    );
    expect(kept.map((i) => i.key).sort()).toEqual(["big", "mid"]);
    expect(other).toEqual({ value: 1, count: 2 });
  });

  it("keeps a lone small item instead of hiding it behind Other", () => {
    const { kept, other } = foldSmall(
      [
        { key: "big", value: 99.5 },
        { key: "dust", value: 0.5 },
      ],
      0.01,
    );
    expect(kept.map((i) => i.key).sort()).toEqual(["big", "dust"]);
    expect(other).toBeNull();
  });

  it("drops non-positive values and survives an all-zero portfolio", () => {
    expect(foldSmall([{ key: "z", value: 0 }])).toEqual({ kept: [], other: null });
    expect(foldSmall([])).toEqual({ kept: [], other: null });
  });
});
