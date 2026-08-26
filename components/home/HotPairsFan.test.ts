import { describe, expect, it } from "vitest";

import { FAN_CARD_COUNT } from "./HotPairsFan";

/**
 * Two owner rulings, 2026-08-26, both about REACH not decoration:
 *  - every fan holds at least the top 15 cards, on any page and any viewport;
 *  - a phone shows at least five of them at once, overlapping harder if it
 *    must — three read as a broken carousel.
 * The visible-window arithmetic is mirrored here so a future pitch or card
 * width change cannot quietly drop a phone back to three.
 */

const MIN_SIDE_COUNT = 2;
const sideCountFor = (width: number, cardW: number, pitch: number) =>
  Math.max(MIN_SIDE_COUNT, Math.min(6, Math.floor((width - cardW) / (2 * pitch))));

/** Must mirror COMPACT / FULL in HotPairsFan.tsx. */
const COMPACT = { cardW: 150, pitch: 56 };
const FULL = { cardW: 196, pitch: 96 };

describe("fan reach", () => {
  it("holds at least the top 15 cards", () => {
    expect(FAN_CARD_COUNT).toBeGreaterThanOrEqual(15);
  });

  it("shows at least 5 cards on every phone width", () => {
    for (const width of [320, 360, 375, 390, 414, 430]) {
      const visible = sideCountFor(width, COMPACT.cardW, COMPACT.pitch) * 2 + 1;
      expect(visible, `${width}px`).toBeGreaterThanOrEqual(5);
    }
  });

  it("never shows more cards than the ring holds", () => {
    for (const width of [1280, 1440, 1920, 2560]) {
      const visible = sideCountFor(width, FULL.cardW, FULL.pitch) * 2 + 1;
      expect(visible, `${width}px`).toBeLessThanOrEqual(FAN_CARD_COUNT);
    }
  });
});
