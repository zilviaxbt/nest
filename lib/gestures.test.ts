import { describe, expect, it } from "vitest";

import {
  AXIS_LOCK_PX,
  DRAWER_MAX_W_PX,
  FLING_PX_PER_MS,
  drawerWidth,
  overlayOpacity,
  panelOffset,
  resolveAxis,
  shouldSettleOpen,
} from "@/lib/gestures";

describe("drawerWidth", () => {
  it("caps at the design width on a roomy viewport", () => {
    expect(drawerWidth(1024)).toBe(DRAWER_MAX_W_PX);
  });

  it("falls back to 85vw on a narrow phone, matching max-w-[85vw]", () => {
    expect(drawerWidth(320)).toBeCloseTo(272);
  });
});

describe("resolveAxis", () => {
  it("stays undecided until the finger has actually moved", () => {
    // Claiming the gesture here would steal taps and the start of every scroll.
    expect(resolveAxis(0, 0)).toBeNull();
    expect(resolveAxis(AXIS_LOCK_PX - 1, AXIS_LOCK_PX - 1)).toBeNull();
  });

  it("locks horizontal for a sideways pull", () => {
    expect(resolveAxis(40, 5)).toBe("horizontal");
    expect(resolveAxis(-40, 5)).toBe("horizontal");
  });

  it("locks vertical for a scroll, even one drifting sideways", () => {
    expect(resolveAxis(12, 40)).toBe("vertical");
  });
});

describe("panelOffset", () => {
  it("tracks the finger while opening, from hidden to flush", () => {
    expect(panelOffset(0, 288, true)).toBe(-288);
    expect(panelOffset(100, 288, true)).toBe(-188);
    expect(panelOffset(288, 288, true)).toBe(0);
  });

  it("tracks the finger while closing", () => {
    expect(panelOffset(0, 288, false)).toBe(0);
    expect(panelOffset(-100, 288, false)).toBe(-100);
  });

  it("never overshoots either end", () => {
    // Dragging past open must not shove the panel off the right side.
    expect(panelOffset(500, 288, true)).toBe(0);
    expect(panelOffset(-500, 288, false)).toBe(-288);
  });
});

describe("overlayOpacity", () => {
  it("fades in step with the panel", () => {
    expect(overlayOpacity(-288, 288)).toBe(0);
    expect(overlayOpacity(-144, 288)).toBeCloseTo(0.5);
    expect(overlayOpacity(0, 288)).toBe(1);
  });

  it("survives a zero width rather than dividing by it", () => {
    expect(overlayOpacity(0, 0)).toBe(0);
  });
});

describe("shouldSettleOpen", () => {
  it("uses the halfway point when the finger is unhurried", () => {
    expect(shouldSettleOpen(-100, 288, 0)).toBe(true);
    expect(shouldSettleOpen(-200, 288, 0)).toBe(false);
  });

  it("lets a flick win over distance in both directions", () => {
    // Barely opened, but thrown — that has to count as open.
    expect(shouldSettleOpen(-280, 288, FLING_PX_PER_MS + 0.1)).toBe(true);
    // Nearly all the way open, but flicked back shut.
    expect(shouldSettleOpen(-10, 288, -(FLING_PX_PER_MS + 0.1))).toBe(false);
  });
});
