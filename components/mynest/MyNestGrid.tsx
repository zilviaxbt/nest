"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  Responsive,
  WidthProvider,
  type Layout,
  type LayoutItem,
  type ResponsiveLayouts,
} from "react-grid-layout/legacy";
import { Lock, LockOpen, RotateCcw } from "lucide-react";
import { btnPrimaryOutline } from "@/components/ui/button-recipes";
import {
  GRID_LOCK_TOGGLE_EVENT,
  GRID_RESET_VIEW_EVENT,
} from "@/components/palette/palette-data";
import "react-grid-layout/css/styles.css";
import "react-resizable/css/styles.css";

const ResponsiveGridLayout = WidthProvider(Responsive);

export interface GridWidget {
  id: string;
  node: ReactNode;
}

/** A single widget's default placement/size on the 12-column grid. */
export interface WidgetLayout {
  i: string;
  x: number;
  y: number;
  w: number;
  h: number;
  minW?: number;
  minH?: number;
  maxW?: number;
  maxH?: number;
}

const DEFAULT_STORAGE_KEY = "mynest-layout-v4";

/** Breakpoints and column counts. Below `sm` the grid collapses to a stack. */
const BREAKPOINTS = { lg: 1024, md: 640, sm: 0 } as const;
const COLS = { lg: 12, md: 12, sm: 1 } as const;
const ROW_HEIGHT = 30;
const MARGIN: [number, number] = [16, 16];

interface StoredLayout {
  layouts: ResponsiveLayouts;
  locked: boolean;
}

/**
 * Reconcile a stored responsive-layouts object with the widgets that currently
 * exist. For every breakpoint present in storage (and always `lg`):
 *  - drop items for widgets that no longer exist,
 *  - append a default placement for any widget missing from that breakpoint
 *    (so widgets added after a layout was saved show up at a sane size instead
 *    of react-grid-layout's tiny 1x1 auto-placement), and
 *  - heal items that were previously persisted smaller than their allowed
 *    minimum (e.g. a 1x1 auto-placement that got saved) by restoring defaults.
 */
function reconcile(
  stored: ResponsiveLayouts,
  defaultLayout: WidgetLayout[],
  validIds: Set<string>
): ResponsiveLayouts {
  const defById = new Map(defaultLayout.map((d) => [d.i, d]));
  const out: Record<string, LayoutItem[]> = {};

  const breakpoints = new Set<string>(Object.keys(stored));
  breakpoints.add("lg");

  for (const bp of breakpoints) {
    const items = (stored[bp] ?? [])
      .filter((it) => validIds.has(it.i))
      .map((it) => {
        const def = defById.get(it.i);
        if (!def) return { ...it };
        // Only heal the clear "shrunk to a dot" corruption: both dimensions
        // below the widget's minimums. This avoids false positives on the
        // single-column `sm` breakpoint where widths are legitimately clamped.
        if (it.w < (def.minW ?? 1) && it.h < (def.minH ?? 1)) {
          return { ...def };
        }
        // Carry the widget's current size constraints onto the persisted item so
        // react-grid-layout keeps enforcing them, and snap any item saved beyond
        // a newly-tightened max (e.g. before a maxH cap existed) back to default.
        const merged: LayoutItem = {
          ...it,
          minW: def.minW,
          minH: def.minH,
          maxW: def.maxW,
          maxH: def.maxH,
        };
        if (def.maxH != null && merged.h > def.maxH) merged.h = def.h;
        if (def.maxW != null && merged.w > def.maxW) merged.w = def.w;
        // Symmetric heal: a persisted height below the widget's (possibly
        // newly-raised) minimum is stale — snap to default. Lets widgets whose
        // size derives from a setting (e.g. Live Feed row count) migrate saved
        // layouts in both directions.
        if (def.minH != null && merged.h < def.minH) merged.h = def.h;
        // Width-collapse heal: a persisted width below minimum on a multi-
        // column breakpoint means a corrupted save (e.g. the grid measured
        // ~0px width for one paint and persisted the squished layout) — the
        // "everything in a skinny left column until Reset view" state. The
        // single-column `sm` breakpoint legitimately clamps widths, so it is
        // exempt.
        if (bp !== "sm" && def.minW != null && merged.w < def.minW) {
          return { ...def };
        }
        return merged;
      });

    const present = new Set(items.map((it) => it.i));
    for (const def of defaultLayout) {
      // Only append defaults for widgets that actually exist — defaultLayout
      // may legitimately contain entries for currently-hidden widgets, and
      // feeding those to react-grid-layout makes it fight the layout on
      // every sync (drop → auto-place → heal → compact, visibly thrashing).
      if (!validIds.has(def.i)) continue;
      if (!present.has(def.i)) items.push({ ...def });
    }
    out[bp] = items;
  }

  return out;
}

function idsKey(ids: Set<string>): string {
  return [...ids].sort().join("|");
}

/**
 * Content equality for responsive layouts (position/size per item per
 * breakpoint). Used to break the feedback loop where every onLayoutChange
 * produces a new object identity, which makes the legacy grid adapter
 * re-sync and re-emit onLayoutChange forever.
 */
function layoutsEqual(a: ResponsiveLayouts, b: ResponsiveLayouts): boolean {
  const abps = Object.keys(a);
  const bbps = Object.keys(b);
  if (abps.length !== bbps.length) return false;
  for (const bp of abps) {
    const ai = a[bp] ?? [];
    const bi = b[bp] ?? [];
    if (ai.length !== bi.length) return false;
    const byId = new Map(bi.map((it) => [it.i, it]));
    for (const it of ai) {
      const o = byId.get(it.i);
      if (!o) return false;
      if (it.x !== o.x || it.y !== o.y || it.w !== o.w || it.h !== o.h) {
        return false;
      }
    }
  }
  return true;
}

/**
 * A draggable, resizable tiling dashboard for My Nest, built on
 * react-grid-layout. Unlock "arrange mode" via the top-right toggle to drag
 * widgets anywhere and resize them from their right/bottom edges; the remaining
 * widgets reflow to fill freed space (vertical compaction). Layout and lock
 * state persist to localStorage.
 */
export function MyNestGrid({
  widgets,
  defaultLayout,
  title,
  subtitle,
  storageKey = DEFAULT_STORAGE_KEY,
  toolbar,
  layoutRevision,
  onResetView,
}: {
  widgets: GridWidget[];
  defaultLayout: WidgetLayout[];
  title?: string;
  subtitle?: ReactNode;
  /** localStorage key for layout + lock state. Defaults to My Nest's key. */
  storageKey?: string;
  /** Extra controls rendered beside Reset / Lock (e.g. Multi Chart count). */
  toolbar?: ReactNode;
  /** Runs alongside Reset view (button AND palette action) — the owner of any
   * board state beyond layout (e.g. hidden widgets) restores it here. */
  onResetView?: () => void;
  /**
   * Bump when default-layout CONSTRAINTS change for existing widgets (e.g. a
   * widget's height now derives from a user setting). Forces a clean grid
   * remount with the reconciled layout — the legacy adapter cannot be trusted
   * to re-sync constraint changes on a live grid (see the add-widget thrash).
   */
  layoutRevision?: string | number;
}) {
  const validIds = useMemo(() => new Set(widgets.map((w) => w.id)), [widgets]);
  const validIdsKey = useMemo(() => idsKey(validIds), [validIds]);
  const defaultLayouts = useMemo<ResponsiveLayouts>(
    () => ({ lg: defaultLayout.map((it) => ({ ...it })) }),
    [defaultLayout]
  );

  const [layouts, setLayouts] = useState<ResponsiveLayouts>(defaultLayouts);
  const [locked, setLocked] = useState(true);
  const hydrated = useRef(false);
  const prevIdsKey = useRef<string | null>(null);
  const lockedRef = useRef(locked);
  lockedRef.current = locked;
  const gridRootRef = useRef<HTMLDivElement>(null);

  /**
   * Neutralize orphaned RGL drag/resize chrome (stuck placeholder / classes).
   * NEVER remove the placeholder node — it is React-managed, and pulling it
   * out of the DOM makes React throw "removeChild … not a child" when it
   * unmounts the placeholder itself (seen when resizing against min/max
   * constraints). Hiding via class is safe: RGL re-renders the className on
   * the next gesture, which un-hides it exactly when it's needed again.
   */
  const clearArrangeArtifacts = useCallback(() => {
    const root = gridRootRef.current;
    if (!root) return;
    root
      .querySelectorAll(".react-grid-placeholder")
      .forEach((el) => el.classList.add("rgl-ghost"));
    root.querySelectorAll(".react-grid-item").forEach((el) => {
      el.classList.remove("react-draggable-dragging", "resizing");
    });
  }, []);

  const persist = useCallback(
    (next: StoredLayout) => {
      try {
        localStorage.setItem(storageKey, JSON.stringify(next));
      } catch {
        /* storage may be unavailable */
      }
    },
    [storageKey]
  );

  // Load persisted layout on the client after mount to avoid hydration drift.
  useEffect(() => {
    try {
      const raw = localStorage.getItem(storageKey);
      if (raw) {
        const parsed = JSON.parse(raw) as StoredLayout;
        setLayouts(reconcile(parsed.layouts ?? defaultLayouts, defaultLayout, validIds));
        if (typeof parsed.locked === "boolean") setLocked(parsed.locked);
      } else {
        setLayouts(defaultLayouts);
      }
    } catch {
      /* ignore malformed storage */
    }
    hydrated.current = true;
    prevIdsKey.current = validIdsKey;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storageKey]);

  const layoutsRef = useRef(layouts);
  layoutsRef.current = layouts;

  // What the grid actually renders: always consistent with the CURRENT
  // widget set, even on the render where a widget was just added/removed.
  // Feeding the grid an entry-complete layout (plus the remount key below)
  // means the legacy adapter never auto-places an unknown child — the
  // 1x1-vs-default fight that thrashed the whole board.
  const gridLayouts = useMemo(
    () => reconcile(layouts, defaultLayout, validIds),
    [layouts, defaultLayout, validIds]
  );

  // When the widget set changes (e.g. Multi Chart count, widget add/remove),
  // drop orphans and append defaults for new ids without wiping existing
  // placements. Runs as a layout effect so the corrected layout lands in the
  // same paint as react-grid-layout's own sync — one settle, no visible
  // thrash between auto-placement and the healed placement.
  useLayoutEffect(() => {
    if (!hydrated.current) return;
    if (prevIdsKey.current === validIdsKey) return;
    prevIdsKey.current = validIdsKey;
    const next = reconcile(layoutsRef.current, defaultLayout, validIds);
    setLayouts(next);
    persist({ layouts: next, locked: lockedRef.current });
  }, [validIdsKey, validIds, defaultLayout, persist]);

  const onLayoutChange = useCallback(
    (_current: Layout, allLayouts: ResponsiveLayouts) => {
      if (!hydrated.current) return;
      // Only accept real changes — echoing back an equal-but-new object
      // makes the grid re-sync against the new prop identity and emit
      // again, thrashing the whole board (and localStorage) in a loop.
      if (layoutsEqual(layoutsRef.current, allLayouts)) return;
      setLayouts(allLayouts);
      persist({ layouts: allLayouts, locked: lockedRef.current });
    },
    [persist]
  );

  const editing = !locked;

  // When locking (or after a gesture ends while locked), clear any leftover
  // placeholder / dragging classes so a tile can't stay yellow-highlighted.
  useEffect(() => {
    if (editing) return;
    clearArrangeArtifacts();
  }, [editing, clearArrangeArtifacts]);

  const toggleLock = () => {
    setLocked((prev) => {
      const next = !prev;
      if (next) {
        // next === locked; clear before paint settles
        requestAnimationFrame(() => clearArrangeArtifacts());
      }
      persist({ layouts, locked: next });
      return next;
    });
  };

  const resetView = () => {
    const fresh = { lg: defaultLayout.map((it) => ({ ...it })) };
    setLayouts(fresh);
    persist({ layouts: fresh, locked });
    // Board-state reset beyond layout (owner ruling 2026-08-26: Reset view
    // also brings removed widgets back) — the state's owner does the work.
    onResetView?.();
  };

  // Command Palette bridge (docs/AURORA.md → "New features" P1): the "> "
  // actions drive this board's lock/reset through window events so the grid
  // stays the only owner of layout state. Refs keep the one-time listeners on
  // the latest closures.
  const toggleLockRef = useRef(toggleLock);
  toggleLockRef.current = toggleLock;
  const resetViewRef = useRef(resetView);
  resetViewRef.current = resetView;
  useEffect(() => {
    const onLockToggle = () => toggleLockRef.current();
    const onResetView = () => resetViewRef.current();
    window.addEventListener(GRID_LOCK_TOGGLE_EVENT, onLockToggle);
    window.addEventListener(GRID_RESET_VIEW_EVENT, onResetView);
    return () => {
      window.removeEventListener(GRID_LOCK_TOGGLE_EVENT, onLockToggle);
      window.removeEventListener(GRID_RESET_VIEW_EVENT, onResetView);
    };
  }, []);

  // Nudge charts / canvases to re-measure after a resize or move settles.
  const notifyResize = useCallback(() => {
    window.dispatchEvent(new Event("resize"));
  }, []);

  const onDragStop = useCallback(() => {
    notifyResize();
    if (lockedRef.current) clearArrangeArtifacts();
  }, [notifyResize, clearArrangeArtifacts]);

  const onResizeStop = useCallback(() => {
    notifyResize();
    if (lockedRef.current) clearArrangeArtifacts();
    else {
      // Still hide orphan placeholders; keep editing outlines. (Class-based —
      // see clearArrangeArtifacts for why we never .remove() these nodes.)
      const root = gridRootRef.current;
      root
        ?.querySelectorAll(".react-grid-placeholder")
        .forEach((el) => el.classList.add("rgl-ghost"));
    }
  }, [notifyResize, clearArrangeArtifacts]);

  return (
    <div className="flex flex-col gap-2">
      {/* Board chrome — component grammar: 20px Satoshi 600 title, mono
          micro-label status line (furniture), sm secondary buttons (sans,
          never uppercase), focus rings everywhere. */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          {title ? (
            <h1 className="truncate text-xl font-semibold leading-tight text-foreground">
              {title}
            </h1>
          ) : null}
          <p className="terminal-title truncate leading-tight max-md:whitespace-normal">
            {editing
              ? "Arrange mode — drag to move · drag an edge to resize"
              : subtitle ?? ""}
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {toolbar}
          {/* Board controls speak the app's ONE button voice — the shared
              outline recipe every other control uses (Connect, row actions),
              so a theme's button tokens dress them too (owner call
              2026-08-26: these read as foreign chips in Satoshi 2). */}
          <button
            type="button"
            onClick={resetView}
            className={`${btnPrimaryOutline} h-8 gap-1.5 px-3 text-[12px] focus-visible:ring-offset-2 focus-visible:ring-offset-background`}
            title="Reset widgets to their default positions and sizes, and bring back any you removed"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            Reset view
          </button>
          <button
            type="button"
            onClick={toggleLock}
            className={`${btnPrimaryOutline} h-8 shrink-0 gap-1.5 px-3 text-[12px] focus-visible:ring-offset-2 focus-visible:ring-offset-background ${
              // Engaged reads as the hover state made permanent.
              editing ? "border-primary bg-primary/10 text-primary" : ""
            }`}
            title={editing ? "Lock layout" : "Unlock to rearrange and resize widgets"}
            aria-pressed={editing}
          >
            {editing ? <LockOpen className="h-3.5 w-3.5" /> : <Lock className="h-3.5 w-3.5" />}
            {editing ? "Layout unlocked" : "Layout locked"}
          </button>
        </div>
      </div>

      <div
        ref={gridRootRef}
        className={editing ? "mynest-grid mynest-grid--editing" : "mynest-grid"}
      >
        <ResponsiveGridLayout
          key={`${validIdsKey}:${layoutRevision ?? ""}`}
          layouts={gridLayouts}
          breakpoints={BREAKPOINTS}
          cols={COLS}
          rowHeight={ROW_HEIGHT}
          margin={MARGIN}
          containerPadding={[0, 0]}
          isDraggable={editing}
          isResizable={editing}
          resizeHandles={["s", "e", "se"]}
          compactType="vertical"
          measureBeforeMount
          useCSSTransforms={false}
          draggableCancel="input,textarea,select,.rgl-no-drag"
          onLayoutChange={onLayoutChange}
          onResize={notifyResize}
          onResizeStop={onResizeStop}
          onDragStop={onDragStop}
        >
          {widgets.map((w) => (
            <div key={w.id} className="mynest-grid-item h-full">
              {w.node}
            </div>
          ))}
        </ResponsiveGridLayout>
      </div>
    </div>
  );
}

export type { LayoutItem };
