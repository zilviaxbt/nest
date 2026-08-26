import { describe, expect, it } from "vitest";

import { SWIPE_OPEN_PX, SWIPE_SLOP_PX, isDrawerOpenSwipe } from "@/lib/gestures";

describe("isDrawerOpenSwipe", () => {
  it("opens on a clean rightward pull", () => {
    expect(isDrawerOpenSwipe(80, 4)).toBe(true);
  });

  it("ignores a leftward pull", () => {
    expect(isDrawerOpenSwipe(-80, 4)).toBe(false);
  });

  it("ignores a rightward twitch that never travels far enough", () => {
    expect(isDrawerOpenSwipe(SWIPE_OPEN_PX, 0)).toBe(false);
    expect(isDrawerOpenSwipe(SWIPE_OPEN_PX + 1, 0)).toBe(true);
  });

  it("treats a steep diagonal as a scroll, not a swipe", () => {
    // Far enough right, but the finger is really travelling down the page.
    expect(isDrawerOpenSwipe(200, SWIPE_SLOP_PX)).toBe(false);
    expect(isDrawerOpenSwipe(200, SWIPE_SLOP_PX - 1)).toBe(true);
  });

  it("measures vertical drift in both directions", () => {
    // A thumb arcing upward must be judged the same as one arcing downward.
    expect(isDrawerOpenSwipe(200, -SWIPE_SLOP_PX)).toBe(false);
    expect(isDrawerOpenSwipe(200, -(SWIPE_SLOP_PX - 1))).toBe(true);
  });
});
