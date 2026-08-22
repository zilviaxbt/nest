"use client";

/**
 * Shared age ⇄ absolute-time display state for every explorer time column.
 *
 * One module-level store (same pattern as lib/hooks/useLiveTrades.ts):
 * - a persisted display mode ("age" | "absolute") that every time cell follows,
 *   so clicking any table's time header flips the whole explorer at once, and
 * - one shared 1s ticker that live-updates every relative age on the page
 *   through a single interval instead of one interval per cell.
 *
 * The store half is framework-free so it stays unit-testable in node; the
 * React bindings live at the bottom.
 */

import { useEffect, useState, useSyncExternalStore } from "react";

export type TimeDisplayMode = "age" | "absolute";

export const TIME_MODE_STORAGE_KEY = "nest.explorer.time-mode";

type Listener = () => void;

/* ── Mode store ──────────────────────────────────────────────────────── */

let mode: TimeDisplayMode | null = null; // lazily hydrated from storage
const modeListeners = new Set<Listener>();

function readStoredMode(): TimeDisplayMode {
  try {
    return globalThis.localStorage?.getItem(TIME_MODE_STORAGE_KEY) === "absolute"
      ? "absolute"
      : "age";
  } catch {
    return "age"; // storage unavailable (SSR, privacy mode) — default to age
  }
}

export function getTimeDisplayMode(): TimeDisplayMode {
  if (mode === null) mode = readStoredMode();
  return mode;
}

export function setTimeDisplayMode(next: TimeDisplayMode): void {
  if (getTimeDisplayMode() === next) return;
  mode = next;
  try {
    globalThis.localStorage?.setItem(TIME_MODE_STORAGE_KEY, next);
  } catch {
    /* persistence is best-effort */
  }
  for (const fn of modeListeners) fn();
}

export function toggleTimeDisplayMode(): void {
  setTimeDisplayMode(getTimeDisplayMode() === "age" ? "absolute" : "age");
}

export function subscribeTimeDisplayMode(fn: Listener): () => void {
  modeListeners.add(fn);
  return () => {
    modeListeners.delete(fn);
  };
}

/* ── Shared age ticker ───────────────────────────────────────────────── */

const TICK_MS = 1000;
const tickListeners = new Set<Listener>();
let tickTimer: ReturnType<typeof setInterval> | null = null;

/**
 * Subscribe to the shared 1s tick. The interval starts with the first
 * subscriber and is cleared when the last one leaves — N ticking ages on a
 * page cost one timer, not N.
 */
export function subscribeAgeTick(fn: Listener): () => void {
  tickListeners.add(fn);
  if (!tickTimer) {
    tickTimer = setInterval(() => {
      // Backgrounded tabs skip the churn; the next visible tick corrects.
      // (globalThis: the store half must stay runnable in node for tests.)
      if (globalThis.document?.visibilityState === "hidden") return;
      for (const listener of tickListeners) listener();
    }, TICK_MS);
  }
  return () => {
    tickListeners.delete(fn);
    if (tickListeners.size === 0 && tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
  };
}

/** Number of active tick subscribers — exposed for tests. */
export function ageTickSubscriberCount(): number {
  return tickListeners.size;
}

/* ── Formatting ──────────────────────────────────────────────────────── */

/**
 * Compact absolute local time for table cells: "Jul 31, 02:14:09 PM".
 * The year is only added when it isn't the current one.
 */
export function formatAbsoluteTime(tsSeconds: number | null | undefined): string {
  if (!tsSeconds) return "—";
  const d = new Date(tsSeconds * 1000);
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

/* ── React bindings ──────────────────────────────────────────────────── */

const getServerSnapshot = (): TimeDisplayMode => "age";

/** Current display mode; re-renders on toggle. SSR always sees "age". */
export function useTimeDisplayMode(): TimeDisplayMode {
  return useSyncExternalStore(subscribeTimeDisplayMode, getTimeDisplayMode, getServerSnapshot);
}

/** Re-render on the shared 1s tick while `enabled` (i.e. while showing ages). */
export function useAgeTick(enabled = true): void {
  const [, force] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    return subscribeAgeTick(() => force((n) => n + 1));
  }, [enabled]);
}

/* ── Test support ────────────────────────────────────────────────────── */

/** Reset module state between unit tests. Not for app code. */
export function _resetTimeDisplayForTests(): void {
  mode = null;
  modeListeners.clear();
  tickListeners.clear();
  if (tickTimer) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
}
