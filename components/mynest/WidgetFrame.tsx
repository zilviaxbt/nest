"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Maximize2, Minimize2 } from "lucide-react";
import { WidgetDataAge, type WidgetFeedSpec } from "./WidgetDataAge";

export type { WidgetFeedSpec };

/**
 * WidgetFrame v2 — the My Nest widget chrome (docs/AURORA.md → "Widget
 * chrome"). Evolves in place: same component, same grid contract. Sizing,
 * dragging and resizing stay owned by the surrounding tiling grid.
 *
 * Title bar (h-7): mono .terminal-title voice, then the optional context
 * chip; right cluster in spec order — (1) data-age tick for widgets with a
 * real feed ("real or absent": no feed prop, no tick), (2) per-widget
 * actions, (3) maximize.
 *
 * Left affordance: the 6-dot drag grip, visible only in arrange mode
 * (.mynest-grid--editing CSS) — the locked board stays clean.
 *
 * Live emphasis: content that receives a tick calls useWidgetSpark() and the
 * frame fires the spark flash ONCE (animate-trade-flash, retargeted to
 * --spark). Reduced motion: a 2px heat-edge tick appears and clears with no
 * transition (.widget-spark-edge).
 *
 * Focused-pair broadcast (Wave 6): when the board marks this widget focused
 * (⌘1–9 / palette), the frame carries the inset heat edge on its left border
 * — the platform's one emphasis gesture. Depth means attention, never
 * decoration; the edge composes with the maximized L3 shadow via the
 * --tw-shadow var so neither clobbers the other.
 *
 * Maximized = L3: solid bg-card, the system's only drop shadow, the existing
 * fixed-inset overlay with the one sanctioned blur; Esc always closes.
 */

const WidgetSparkContext = createContext<(() => void) | null>(null);

const noopSpark = () => {};

/**
 * The surrounding frame's one-shot spark trigger. Widget content calls this
 * when it receives a genuine tick (trade print, price cross, alert hit) —
 * never on timers or filter changes. Outside a WidgetFrame it is a no-op.
 */
export function useWidgetSpark(): () => void {
  return useContext(WidgetSparkContext) ?? noopSpark;
}

/**
 * The arrange-mode drag affordance: a 2×3 grid of 2px currentColor dots at
 * the title bar's left. Pure affordance for the tile drag the grid already
 * provides (not a button), hence aria-hidden; CSS keeps it absent outside
 * arrange mode. Exported for widgets that keep a custom strip chrome (news).
 */
export function WidgetGrip() {
  return (
    <span
      aria-hidden
      className="widget-grip shrink-0 items-center text-muted-foreground/70"
    >
      <svg width="6" height="10" viewBox="0 0 6 10" fill="currentColor">
        <circle cx="1" cy="1" r="1" />
        <circle cx="5" cy="1" r="1" />
        <circle cx="1" cy="5" r="1" />
        <circle cx="5" cy="5" r="1" />
        <circle cx="1" cy="9" r="1" />
        <circle cx="5" cy="9" r="1" />
      </svg>
    </span>
  );
}

export function WidgetFrame({
  title,
  children,
  flush = false,
  feed,
  actions,
  contextChip,
  focused = false,
  hideMaximize = false,
}: {
  title: string;
  children: ReactNode;
  /** Omit content padding so full-bleed widgets (rows, feeds) sit flush. */
  flush?: boolean;
  /** The widget's REAL feed stamp + budget. Absent feed = no tick, ever. */
  feed?: WidgetFeedSpec;
  /** Per-widget header actions (existing pattern), before the maximize toggle. */
  actions?: ReactNode;
  /**
   * ONE inline identity chip for token-scoped widgets (16px round avatar +
   * mono symbol in the governed --token-accent) — the only identity color
   * permitted in chrome.
   */
  contextChip?: ReactNode;
  /**
   * Board focus (focused-pair broadcast): the frame carries the left heat
   * edge. Purely visual — focus state lives with the board client.
   */
  focused?: boolean;
  /** Drop the maximize toggle — for seats where a header action replaces it
   * (owner ruling 2026-08-26: the screener Live Feed's Open-full-feed link). */
  hideMaximize?: boolean;
}) {
  const [maximized, setMaximized] = useState(false);
  const [flashSeq, setFlashSeq] = useState(0);
  const [edgeTick, setEdgeTick] = useState(false);
  const edgeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const fireSpark = useCallback(() => {
    if (
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    ) {
      // Motion-table fallback: the heat-edge tick appears and clears, no motion.
      setEdgeTick(true);
      if (edgeTimer.current) clearTimeout(edgeTimer.current);
      edgeTimer.current = setTimeout(() => setEdgeTick(false), 1_200);
    } else {
      // Keyed remount restarts the one-shot; it never loops.
      setFlashSeq((n) => n + 1);
    }
  }, []);

  useEffect(
    () => () => {
      if (edgeTimer.current) clearTimeout(edgeTimer.current);
    },
    []
  );

  // Maximized is an L3 overlay — Esc always closes (component grammar).
  useEffect(() => {
    if (!maximized) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMaximized(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [maximized]);

  // Nudge charts/canvases to re-measure after the maximize geometry change —
  // the same window-resize signal the grid dispatches after drag/resize.
  const firstGeometry = useRef(true);
  useEffect(() => {
    if (firstGeometry.current) {
      firstGeometry.current = false;
      return;
    }
    const raf = requestAnimationFrame(() => window.dispatchEvent(new Event("resize")));
    return () => cancelAnimationFrame(raf);
  }, [maximized]);

  return (
    <>
      {maximized ? (
        <div
          className="fixed inset-0 z-[55] bg-black/60 backdrop-blur-sm"
          onClick={() => setMaximized(false)}
        />
      ) : null}
      <section
        data-desk-focused={focused || undefined}
        className={`flex h-full w-full flex-col overflow-hidden rounded-lg border border-border ${
          maximized
            ? "fixed inset-3 z-[60] bg-card shadow-[0_24px_48px_-24px_rgba(0,0,0,0.6)] sm:inset-6"
            : // One surface everywhere (owner rulings 2026-08-26, iterated):
              // first solid to end the half-solid/half-clear confusion, then
              // eased to the swap ticket's bg-card/75 — near-solid, with the
              // barest breath of the backdrop, identical on every widget.
              "relative bg-card/75"
        }${focused ? " heat-edge-primary" : ""}${edgeTick ? " widget-spark-edge" : ""}`}
      >
        {flashSeq > 0 ? (
          <div
            key={flashSeq}
            aria-hidden
            className="pointer-events-none absolute inset-0 z-20 animate-trade-flash"
            onAnimationEnd={() => setFlashSeq(0)}
          />
        ) : null}
        <header className="flex h-7 shrink-0 items-center gap-2 border-b border-border px-2.5">
          <WidgetGrip />
          <h2 className="terminal-title truncate">{title}</h2>
          {contextChip}
          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            {feed ? <WidgetDataAge {...feed} /> : null}
            {actions}
            {hideMaximize ? null : (
            <button
              type="button"
              onClick={() => setMaximized((m) => !m)}
              className="rgl-no-drag rounded-sm p-1 text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
              title={maximized ? "Restore" : "Maximize"}
              aria-label={maximized ? "Restore widget" : "Maximize widget"}
            >
              {maximized ? (
                <Minimize2 className="h-3.5 w-3.5" />
              ) : (
                <Maximize2 className="h-3.5 w-3.5" />
              )}
            </button>
            )}
          </div>
        </header>

        <WidgetSparkContext.Provider value={fireSpark}>
          <div
            className={`min-h-0 flex-1 overflow-auto ${flush ? "" : "px-3 py-3 sm:px-4"}`}
          >
            {children}
          </div>
        </WidgetSparkContext.Provider>
      </section>
    </>
  );
}
