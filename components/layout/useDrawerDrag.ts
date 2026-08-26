"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import {
  EDGE_ZONE_PX,
  SETTLE_MS,
  drawerWidth,
  overlayOpacity,
  panelOffset,
  resolveAxis,
  shouldSettleOpen,
  type GestureAxis,
} from "@/lib/gestures";

type Gesture = {
  startX: number;
  startY: number;
  /** Position and time of the previous move, for the release velocity. */
  lastX: number;
  lastT: number;
  axis: GestureAxis;
  dragging: boolean;
  width: number;
  /** Opening drags start off-screen; closing drags start flush. */
  opening: boolean;
};

/**
 * A touch that begins inside something the user can scroll sideways belongs to
 * that thing, not to us. Without this the drawer would fight every wide table
 * and the hot-pairs fan whenever one reaches the left edge.
 */
function startsInScrollableX(target: EventTarget | null): boolean {
  let el = target instanceof Element ? target : null;
  while (el) {
    if (el.scrollWidth > el.clientWidth + 1) {
      const { overflowX } = getComputedStyle(el);
      if (overflowX === "auto" || overflowX === "scroll") return true;
    }
    el = el.parentElement;
  }
  return false;
}

/**
 * Finger-tracking open/close for the mobile nav drawer (owner 2026-08-26: drag
 * from anywhere on the left side to expand, the same way to collapse, and "the
 * swiping experience needs to feel seamless").
 *
 * Seamless means the panel follows the finger rather than waiting for a
 * threshold and then jumping, so this writes `transform` straight onto the DOM
 * nodes. Routing every frame through React state would re-render the whole nav
 * list sixty times a second.
 *
 * Returns refs for the Radix overlay and content, plus the two flags the drawer
 * needs to keep its CSS animations out of the drag's way.
 */
export function useDrawerDrag(open: boolean, setOpen: (next: boolean) => void) {
  const contentRef = useRef<HTMLDivElement | null>(null);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const gestureRef = useRef<Gesture | null>(null);
  const settleTimer = useRef<number | null>(null);

  // The offset to render on the frame a drag begins. Non-null also means "a
  // drag owns the panel right now", which suppresses both CSS animations.
  const [dragFrom, setDragFrom] = useState<number | null>(null);
  // Stays true from the start of a drag until the drawer is closed again, so
  // the entry animation cannot replay over a panel the finger already placed.
  const [dragSession, setDragSession] = useState(false);
  const [isMobile, setIsMobile] = useState(false);

  const openRef = useRef(open);
  openRef.current = open;

  useEffect(() => {
    const mq = window.matchMedia("(max-width: 767px)");
    const sync = () => setIsMobile(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);

  // A closed drawer ends the session, re-arming the normal open animation.
  useEffect(() => {
    if (!open) setDragSession(false);
  }, [open]);

  const paint = useCallback((offset: number, width: number, ms: number) => {
    const content = contentRef.current;
    const overlay = overlayRef.current;
    if (content) {
      content.style.transition = ms > 0 ? `transform ${ms}ms ease-out` : "none";
      content.style.transform = `translate3d(${offset}px,0,0)`;
    }
    if (overlay) {
      overlay.style.transition = ms > 0 ? `opacity ${ms}ms ease-out` : "none";
      overlay.style.opacity = String(overlayOpacity(offset, width));
    }
  }, []);

  useEffect(() => {
    if (!isMobile) return;

    // touchmove has to be non-passive so the drag can call preventDefault and
    // stop the page scrolling underneath. A permanent non-passive listener on
    // document would cost every scroll on every page its fast path, so the
    // move/end pair is attached only while a candidate touch is in play.
    let detach: (() => void) | null = null;

    const release = () => {
      gestureRef.current = null;
      detach?.();
      detach = null;
    };

    const onMove = (e: TouchEvent) => {
      const g = gestureRef.current;
      if (!g || e.touches.length !== 1) return;
      const touch = e.touches[0];
      const dx = touch.clientX - g.startX;
      const dy = touch.clientY - g.startY;

      if (g.axis === null) {
        g.axis = resolveAxis(dx, dy);
        if (g.axis === null) return; // still ambiguous — leave the touch alone
        // A vertical swipe, or a horizontal one heading the wrong way, belongs
        // to somebody else. Let go of it completely.
        if (g.axis === "vertical" || (g.opening ? dx <= 0 : dx >= 0)) {
          release();
          return;
        }
        g.dragging = true;
        const offset = panelOffset(dx, g.width, g.opening);
        setDragSession(true);
        setDragFrom(offset);
        // Opening mounts the panel, so its first frame is styled by dragFrom —
        // there is no node to paint yet. Closing can be painted right away.
        if (g.opening) setOpen(true);
        else paint(offset, g.width, 0);
      }

      if (!g.dragging) return;
      e.preventDefault(); // claim the gesture from the page's own scrolling
      g.lastX = touch.clientX;
      g.lastT = e.timeStamp;
      paint(panelOffset(dx, g.width, g.opening), g.width, 0);
    };

    const onEnd = (e: TouchEvent) => {
      const g = gestureRef.current;
      release();
      if (!g || !g.dragging) return;
      // Also suppresses the click this lift would synthesize, so a drag that
      // began on the handle does not then toggle the drawer straight back.
      e.preventDefault();

      const touch = e.changedTouches[0];
      const offset = panelOffset(touch.clientX - g.startX, g.width, g.opening);
      const elapsed = Math.max(1, e.timeStamp - g.lastT);
      const velocity = (touch.clientX - g.lastX) / elapsed;
      const willOpen = shouldSettleOpen(offset, g.width, velocity);

      paint(willOpen ? 0 : -g.width, g.width, SETTLE_MS);
      settleTimer.current = window.setTimeout(() => {
        settleTimer.current = null;
        if (willOpen) {
          // Hand the panel back to CSS. React never set these inline styles, so
          // it will not clear them for us.
          const content = contentRef.current;
          const overlay = overlayRef.current;
          if (content) {
            content.style.transition = "";
            content.style.transform = "";
          }
          if (overlay) {
            overlay.style.transition = "";
            overlay.style.opacity = "";
          }
          setDragFrom(null);
        } else {
          // dragFrom stays set through the unmount so the exit animation keeps
          // out: it would otherwise snap the panel back to flush and replay the
          // slide from a place the finger has already left.
          setOpen(false);
          window.setTimeout(() => setDragFrom(null), 0);
        }
      }, SETTLE_MS);
    };

    const onCancel = () => release();

    const onStart = (e: TouchEvent) => {
      // A second finger means a pinch or a two-handed scroll, not our gesture.
      if (e.touches.length !== 1) return;
      if (settleTimer.current !== null) return; // mid-settle — let it land
      const touch = e.touches[0];
      const isOpen = openRef.current;
      // Closed: only the left edge starts a drag. Open: anywhere does, since
      // the panel and its overlay already cover the screen.
      if (!isOpen && touch.clientX > EDGE_ZONE_PX) return;
      if (startsInScrollableX(e.target)) return;

      release(); // a stale candidate must never outlive its touch
      gestureRef.current = {
        startX: touch.clientX,
        startY: touch.clientY,
        lastX: touch.clientX,
        lastT: e.timeStamp,
        axis: null,
        dragging: false,
        width: drawerWidth(window.innerWidth),
        opening: !isOpen,
      };
      document.addEventListener("touchmove", onMove, { passive: false });
      document.addEventListener("touchend", onEnd, { passive: false });
      document.addEventListener("touchcancel", onCancel, { passive: true });
      detach = () => {
        document.removeEventListener("touchmove", onMove);
        document.removeEventListener("touchend", onEnd);
        document.removeEventListener("touchcancel", onCancel);
      };
    };

    document.addEventListener("touchstart", onStart, { passive: true });
    return () => {
      document.removeEventListener("touchstart", onStart);
      release();
      if (settleTimer.current !== null) {
        window.clearTimeout(settleTimer.current);
        settleTimer.current = null;
      }
    };
  }, [isMobile, paint, setOpen]);

  return { contentRef, overlayRef, dragFrom, dragSession };
}
