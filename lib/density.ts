/**
 * Density registry
 * ----------------
 * Single source of truth for the table-density levels the app ships with
 * (docs/AURORA.md → "New features" P0 density item). The actual row heights
 * live in `app/globals.css` as `[data-density="<id>"]` blocks setting
 * `--row-h`; this file only describes the levels for the UI (toggle,
 * palette `> density pit`, persistence) and owns the runtime switching.
 *
 * Switching mirrors the theme mechanism: a pre-hydration script in
 * `app/layout.tsx` applies the persisted level to `<html data-density>`
 * before paint (no flash), and `setDensity` keeps the attribute +
 * localStorage in sync afterwards. Tables re-skin purely via the CSS var —
 * zero component changes.
 */

export const DENSITY_LEVELS = ["comfortable", "dense", "pit"] as const;

export type DensityLevel = (typeof DENSITY_LEVELS)[number];

export interface Density {
  /** Must match the `data-density` attribute value / CSS selector in globals.css. */
  id: DensityLevel;
  /** Human-readable name shown in the UI. */
  label: string;
  /**
   * Table row height in px. Informational (e.g. skeleton sizing) — the
   * rendered height comes from the `--row-h` blocks in globals.css, which
   * must stay in sync with these values.
   */
  rowHeight: number;
}

export const DENSITIES: Density[] = [
  { id: "comfortable", label: "Comfortable", rowHeight: 36 },
  { id: "dense", label: "Dense", rowHeight: 32 },
  { id: "pit", label: "Pit", rowHeight: 28 },
];

export const DEFAULT_DENSITY: DensityLevel = "comfortable";

/** localStorage key used to persist the user's density choice. */
export const DENSITY_STORAGE_KEY = "nest-density";

export function isDensityLevel(value: unknown): value is DensityLevel {
  return (
    typeof value === "string" &&
    (DENSITY_LEVELS as readonly string[]).includes(value)
  );
}

const listeners = new Set<() => void>();

/**
 * Reads the density the pre-hydration script already applied to `<html>`.
 * Safe on the server (returns the default), so it doubles as the
 * `getServerSnapshot` for `useSyncExternalStore`.
 */
export function getDensity(): DensityLevel {
  if (typeof document !== "undefined") {
    const applied = document.documentElement.dataset.density;
    if (isDensityLevel(applied)) return applied;
  }
  return DEFAULT_DENSITY;
}

/** Switch to a density level. No-op for unknown values or on the server. */
export function setDensity(level: DensityLevel): void {
  if (!isDensityLevel(level) || typeof document === "undefined") return;
  document.documentElement.dataset.density = level;
  try {
    localStorage.setItem(DENSITY_STORAGE_KEY, level);
  } catch {
    /* localStorage may be unavailable (private mode, etc.) — ignore. */
  }
  for (const listener of listeners) listener();
}

/**
 * Subscribe to density changes made via `setDensity`
 * (`useSyncExternalStore`-compatible). Returns the unsubscribe function.
 */
export function subscribeDensity(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
