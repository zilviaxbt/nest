/**
 * Touch-gesture geometry for the mobile nav drawer.
 *
 * These live outside the components so they can be tested without a DOM: the
 * web vitest project runs in a node environment, and pulling a component in
 * would drag Radix and next/navigation along with it.
 */

/**
 * How far in from the left edge a touch may start and still open the drawer
 * (owner 2026-08-26: "drag from anywhere on the left side of the screen").
 * Wide enough to catch a thumb that misses the handle, narrow enough that it
 * is not competing with the content for most of the screen.
 */
export const EDGE_ZONE_PX = 32;

/**
 * Movement required before the gesture commits to an axis. Below this a touch
 * is still ambiguous and must be left alone — claiming it earlier would steal
 * taps and the first pixels of every vertical scroll.
 */
export const AXIS_LOCK_PX = 10;

/** Drawer width: `w-72 max-w-[85vw]` expressed in numbers. */
export const DRAWER_MAX_W_PX = 288;
export const DRAWER_MAX_VW = 0.85;

/** How long the panel takes to finish the journey after the finger lifts. */
export const SETTLE_MS = 180;

/**
 * Flick speed (px/ms) that decides the gesture on its own. A fast flick should
 * open or close regardless of distance travelled — that is what makes a short,
 * quick swipe feel like it worked rather than being snapped back.
 */
export const FLING_PX_PER_MS = 0.5;

/** The rendered drawer width for a given viewport, matching the CSS. */
export function drawerWidth(viewportWidth: number): number {
  return Math.min(DRAWER_MAX_W_PX, viewportWidth * DRAWER_MAX_VW);
}

export type GestureAxis = "horizontal" | "vertical" | null;

/**
 * Which way the finger has decided to go, or null while it is still ambiguous.
 * Locking the axis once and honouring it for the rest of the gesture is what
 * keeps a slightly diagonal swipe from fighting the page's vertical scroll.
 */
export function resolveAxis(dx: number, dy: number): GestureAxis {
  if (Math.abs(dx) < AXIS_LOCK_PX && Math.abs(dy) < AXIS_LOCK_PX) return null;
  return Math.abs(dx) > Math.abs(dy) ? "horizontal" : "vertical";
}

/**
 * Where the panel sits for a given finger travel, in px from fully-open (0) to
 * fully-hidden (-width). Clamped so the panel never overshoots either end —
 * dragging past open must not push it off the right side.
 */
export function panelOffset(travelX: number, width: number, opening: boolean): number {
  const raw = opening ? -width + travelX : travelX;
  return Math.max(-width, Math.min(0, raw));
}

/** Overlay dimming tracks how much of the panel is showing. */
export function overlayOpacity(offset: number, width: number): number {
  if (width <= 0) return 0;
  return 1 - Math.min(1, Math.abs(offset) / width);
}

/**
 * Whether to finish opening or fall back closed once the finger lifts.
 *
 * Velocity wins over position so a quick flick counts even if it covered little
 * ground; otherwise the halfway point decides. Used for both directions — near
 * 0 means open, near -width means closed, whichever way the drag was going.
 */
export function shouldSettleOpen(
  offset: number,
  width: number,
  velocityX: number,
): boolean {
  if (velocityX > FLING_PX_PER_MS) return true;
  if (velocityX < -FLING_PX_PER_MS) return false;
  return offset > -width / 2;
}
