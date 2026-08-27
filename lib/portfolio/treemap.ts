/**
 * Squarified treemap layout (Bruls, Huizing & van Wijk 2000), in-house and
 * dependency-free: the Nestfolio hero renders one tile per position, area
 * proportional to USD value. Pure geometry — items in, rectangles out —
 * so the whole layout is node-testable without a DOM.
 */

export interface TreemapItem {
  key: string;
  /** Tile weight (USD value). Non-positive items are dropped before layout. */
  value: number;
}

export interface TreemapRect {
  key: string;
  value: number;
  /** Position and size in the same units as the requested width/height. */
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * Worst aspect ratio a row of areas would have if fixed along a side of
 * length `side` — the squarify decision function (lower is squarer).
 */
function worst(areas: number[], side: number): number {
  const sum = areas.reduce((s, a) => s + a, 0);
  if (sum <= 0 || side <= 0) return Infinity;
  let max = 0;
  let min = Infinity;
  for (const a of areas) {
    if (a > max) max = a;
    if (a < min) min = a;
  }
  const s2 = sum * sum;
  const w2 = side * side;
  return Math.max((w2 * max) / s2, s2 / (w2 * min));
}

/**
 * Lays `items` out inside a width×height box, biggest first. Items with
 * non-positive value are dropped (a tile with no area is not a tile).
 * The output covers the box exactly and never overlaps.
 */
export function squarify(items: TreemapItem[], width = 1, height = 1): TreemapRect[] {
  const positive = items.filter((i) => i.value > 0 && Number.isFinite(i.value));
  if (positive.length === 0 || width <= 0 || height <= 0) return [];
  const sorted = [...positive].sort((a, b) => b.value - a.value);
  const total = sorted.reduce((s, i) => s + i.value, 0);
  // Normalize values to areas that sum to the box area.
  const scale = (width * height) / total;
  const areas = sorted.map((i) => i.value * scale);

  const out: TreemapRect[] = [];
  // Remaining empty rectangle.
  let rx = 0;
  let ry = 0;
  let rw = width;
  let rh = height;

  let row: number[] = [];
  let rowStart = 0; // index of the first item in the current row

  const fixRow = (endExclusive: number): void => {
    const sum = row.reduce((s, a) => s + a, 0);
    if (sum <= 0) return;
    if (rw >= rh) {
      // Row becomes a vertical strip on the left of the remaining rect.
      const stripW = sum / rh;
      let y = ry;
      for (let i = rowStart; i < endExclusive; i++) {
        const h = areas[i] / stripW;
        out.push({ key: sorted[i].key, value: sorted[i].value, x: rx, y, w: stripW, h });
        y += h;
      }
      rx += stripW;
      rw -= stripW;
    } else {
      // Horizontal strip across the top.
      const stripH = sum / rw;
      let x = rx;
      for (let i = rowStart; i < endExclusive; i++) {
        const w = areas[i] / stripH;
        out.push({ key: sorted[i].key, value: sorted[i].value, x, y: ry, w, h: stripH });
        x += w;
      }
      ry += stripH;
      rh -= stripH;
    }
    row = [];
  };

  for (let i = 0; i < areas.length; i++) {
    const side = Math.min(rw, rh);
    const withNext = [...row, areas[i]];
    if (row.length === 0 || worst(withNext, side) <= worst(row, side)) {
      row = withNext;
    } else {
      fixRow(i);
      rowStart = i;
      row = [areas[i]];
    }
  }
  fixRow(areas.length);
  return out;
}

export interface FoldedItems<T extends TreemapItem> {
  kept: T[];
  /** The folded tail, or null when nothing folded. */
  other: { value: number; count: number } | null;
}

/**
 * Folds items below `minShare` of the total value into one "Other" bucket —
 * the treemap rule that keeps dust from rendering as unreadable slivers.
 * A single sub-threshold item stays as itself (an "Other" of one explains
 * less than the item it hides).
 */
export function foldSmall<T extends TreemapItem>(items: T[], minShare = 0.01): FoldedItems<T> {
  const positive = items.filter((i) => i.value > 0 && Number.isFinite(i.value));
  const total = positive.reduce((s, i) => s + i.value, 0);
  if (total <= 0) return { kept: [], other: null };
  const small = positive.filter((i) => i.value / total < minShare);
  if (small.length <= 1) return { kept: positive, other: null };
  const kept = positive.filter((i) => i.value / total >= minShare);
  return {
    kept,
    other: { value: small.reduce((s, i) => s + i.value, 0), count: small.length },
  };
}
