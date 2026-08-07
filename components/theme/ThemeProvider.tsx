"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import {
  DEFAULT_THEME_ID,
  SYSTEM_THEME_ID,
  SYSTEM_THEME_PAIR,
  THEMES,
  THEME_STORAGE_KEY,
  isThemeId,
  isThemePreference,
  resolveThemePreference,
  type SystemThemePair,
  type Theme,
} from "@/lib/themes";

interface ThemeContextValue {
  /** The APPLIED theme id (matches `data-theme` on <html>) — always concrete. */
  themeId: string;
  /** Full metadata for the applied theme. */
  theme: Theme;
  /** All available themes (for building a switcher). */
  themes: Theme[];
  /**
   * What the user picked: a theme id, or "system" (follow prefers-color-scheme
   * through the registry's light⇄dark pair). Switchers mark THIS as active.
   */
  preference: string;
  /** The prefers-color-scheme pairing, or null when no pair is registered. */
  systemPair: SystemThemePair | null;
  /** Switch to a theme by id, or to "system". No-op for unknown values. */
  setTheme: (id: string) => void;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

const prefersLightQuery = () =>
  typeof window !== "undefined"
    ? window.matchMedia("(prefers-color-scheme: light)")
    : null;

/**
 * Reads the persisted preference; falls back to the concrete theme the
 * pre-hydration script already applied to <html> (covers storage failures).
 */
function readInitialPreference(): string {
  try {
    const stored = localStorage.getItem(THEME_STORAGE_KEY);
    if (isThemePreference(stored)) return stored;
  } catch {
    /* localStorage may be unavailable (private mode, etc.) — ignore. */
  }
  if (typeof document !== "undefined") {
    const applied = document.documentElement.dataset.theme;
    if (isThemeId(applied)) return applied;
  }
  return DEFAULT_THEME_ID;
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [preference, setPreference] = useState<string>(DEFAULT_THEME_ID);
  // Tracks prefers-color-scheme while preference === "system"; harmlessly
  // stale otherwise (the applied id then comes straight from `preference`).
  const [prefersLight, setPrefersLight] = useState(false);

  // Sync from localStorage/DOM once mounted (the inline script in the layout
  // resolves + applies the theme before paint to avoid a flash of the wrong
  // theme — including the "system" → pair resolution).
  useEffect(() => {
    setPreference(readInitialPreference());
    setPrefersLight(prefersLightQuery()?.matches ?? false);
  }, []);

  // While on "system", follow the OS live — both directions, no reload.
  useEffect(() => {
    if (preference !== SYSTEM_THEME_ID || !SYSTEM_THEME_PAIR) return;
    const mql = prefersLightQuery();
    if (!mql) return;
    const apply = () => {
      setPrefersLight(mql.matches);
      document.documentElement.dataset.theme = resolveThemePreference(
        SYSTEM_THEME_ID,
        mql.matches,
      );
    };
    apply(); // entering system mode applies the resolved side immediately
    mql.addEventListener("change", apply);
    return () => mql.removeEventListener("change", apply);
  }, [preference]);

  const setTheme = useCallback((id: string) => {
    if (!isThemePreference(id)) return;
    if (id === SYSTEM_THEME_ID && !SYSTEM_THEME_PAIR) return;
    setPreference(id);
    if (id !== SYSTEM_THEME_ID) {
      document.documentElement.dataset.theme = id;
    }
    // ("system" is applied by the effect above, which also re-reads the OS.)
    try {
      localStorage.setItem(THEME_STORAGE_KEY, id);
    } catch {
      /* localStorage may be unavailable (private mode, etc.) — ignore. */
    }
  }, []);

  const value = useMemo<ThemeContextValue>(() => {
    const appliedId = resolveThemePreference(preference, prefersLight);
    const active =
      THEMES.find((t) => t.id === appliedId) ??
      THEMES.find((t) => t.id === DEFAULT_THEME_ID) ??
      THEMES[0];
    return {
      themeId: active.id,
      theme: active,
      themes: THEMES,
      preference,
      systemPair: SYSTEM_THEME_PAIR,
      setTheme,
    };
  }, [preference, prefersLight, setTheme]);

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) {
    throw new Error("useTheme must be used within a <ThemeProvider>");
  }
  return ctx;
}
