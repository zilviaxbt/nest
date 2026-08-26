/**
 * Touch-gesture thresholds shared by the mobile shell.
 *
 * These live outside the components so they can be tested without a DOM: the
 * web vitest project runs in a node environment, and pulling a component in
 * would drag Radix and next/navigation along with it.
 */

/** Rightward travel that commits a drawer-open swipe. */
export const SWIPE_OPEN_PX = 40;

/**
 * Vertical drift above which the gesture reads as a scroll rather than a
 * swipe. Deliberately tighter than the open distance — on a phone the thumb
 * arcs, so a generous slop would steal ordinary vertical scrolls.
 */
export const SWIPE_SLOP_PX = 30;

/**
 * Whether a drag that started on the drawer handle should open the drawer.
 *
 * Both conditions matter: distance alone would fire on a lazy diagonal smear,
 * and direction alone would fire the instant a finger twitched right.
 */
export function isDrawerOpenSwipe(dx: number, dy: number): boolean {
  return dx > SWIPE_OPEN_PX && Math.abs(dy) < SWIPE_SLOP_PX;
}
